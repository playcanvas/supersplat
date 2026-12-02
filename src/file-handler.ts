import { path, Quat, Vec3 } from 'playcanvas';

import type { Pose } from './camera-poses';
import { CreateDropHandler, resolveHandleFiles } from './drop-handler';
import type { CommandOptions } from './editor-command';
import { checkCancelled } from './editor-command';
import { ElementType } from './element';
import type { Events } from './events';
import type { ExportChoices, ExportDialogResult, ExportType, SceneExportOptions } from './export-options';
import { buildExportOptions } from './export-options';
import type { ExportSettings } from './export-settings';
import { loadExportSettings, saveExportSettings } from './export-settings';
import { FileReadBlockedError, readHandle, repickBlocked } from './file-read';
import type { ImportGroup } from './import-analysis';
import { analyzeImport, needsReview } from './import-analysis';
import {
    animationExtension,
    basename,
    documentExtension,
    frameRegex,
    importExtensions,
    isFlatBundleMain,
    isModelFile,
    isPosesFile,
    isTreeBundleMain,
    modelExtensions
} from './import-formats';
import type { BlobReadSource, WriteTarget } from './io';
import { BrowserFileSystem, GsafReader, MappedReadFileSystem, pickWriteTarget, sourcesOf } from './io';
import type { RecentImport } from './recent-files';
import { recentImports } from './recent-files';
import type { Scene } from './scene';
import type { Splat } from './splat';
import type { SogSettings, SpzSettings } from './splat-serialize';
import {
    GpuDeviceLostError,
    serializeSog,
    serializeSpz,
    serializeViewer,
    WebGPUUnavailableError,
    writeSplatFile
} from './splat-serialize';
import type { ImportChoice } from './ui/import-review-dialog';
import { i18n } from './ui/localization';

// ts compiler and vscode find this type, but eslint does not
type FilePickerAcceptType = unknown;

type FileOperationOptions = CommandOptions & {
    throwOnError?: boolean;
    attach?: boolean;
    splats?: Splat[];
    lod?: number;
};

type FileType = 'ply' | 'compressedPly' | 'splat' | 'sog' | 'spz' | 'htmlViewer' | 'packageViewer';

const filePickerTypes: Record<string, FilePickerAcceptType> = {
    ply: {
        description: 'Gaussian Splat PLY File',
        accept: {
            'application/ply': ['.ply']
        }
    },
    compressedPly: {
        description: 'Compressed Gaussian Splat PLY File',
        accept: {
            'application/ply': ['.ply']
        }
    },
    sog: {
        description: 'SOG Scene',
        accept: {
            'application/x-gaussian-splat': ['.json', '.sog'],
            'image/webp': ['.webp']
        }
    },
    lcc: {
        description: 'LCC Scene',
        accept: {
            'application/x-lcc': ['.lcc', '.lcc2', '.bin']
        }
    },
    splat: {
        description: 'Splat File',
        accept: {
            'application/x-gaussian-splat': ['.splat']
        }
    },
    ksplat: {
        description: 'KSplat File',
        accept: {
            'application/x-gaussian-splat': ['.ksplat']
        }
    },
    spz: {
        description: 'SPZ File (Niantic)',
        accept: {
            'application/x-gaussian-splat': ['.spz']
        }
    },
    gsaf: {
        description: 'GSAF Animated Splat',
        accept: {
            'application/x-gaussian-splat': ['.gsaf']
        }
    },
    indexTxt: {
        description: 'Colmap Poses (Images.txt)',
        accept: {
            'text/plain': ['.txt']
        }
    },
    htmlViewer: {
        description: 'Viewer HTML',
        accept: {
            'text/html': ['.html']
        }
    },
    packageViewer: {
        description: 'Viewer ZIP',
        accept: {
            'application/zip': ['.zip']
        }
    }
};

const allImportTypes = {
    description: 'Supported Files',
    accept: {
        'application/ply': ['.ply'],
        'application/x-gaussian-splat': [
            '.json',
            ...modelExtensions.filter((ext) => ext !== '.ply'),
            animationExtension
        ],
        'image/webp': ['.webp'],
        'application/x-lcc': ['.lcc', '.lcc2', '.bin'],
        'text/plain': ['.txt']
    }
};

// the same types for a plain file input
const importAccept = importExtensions.join(',');

// determine if all files share a common filename prefix followed by
// a frame number, e.g. "frame0001.ply", "frame0002.ply", etc.
const isPlySequence = (filenames: string[]) => {
    if (filenames.length < 2) {
        return false;
    }

    const baseMatch = filenames[0].match(frameRegex);
    if (!baseMatch) {
        return false;
    }

    for (let i = 1; i < filenames.length; i++) {
        const thisMatch = filenames[i].match(frameRegex);
        if (!thisMatch || thisMatch[1] !== baseMatch[1]) {
            return false;
        }
    }

    return true;
};

// A multi-file model (SOG, streamed SOG, LCC) has one main file naming it; see
// import-formats for which files those are.
const isBundle = (filenames: string[]) => {
    const bases = filenames.map(basename);
    return bases.filter(isTreeBundleMain).length === 1 || bases.filter(isFlatBundleMain).length === 1;
};

// The file that names a model: the shallowest bundle main file, those that take
// their whole folder first, else the first (single file case).
const findMainIndex = (filenames: string[]) => {
    const shallowest = (test: (base: string) => boolean) =>
        filenames
            .map((f, i) => ({ i, depth: f.split('/').length }))
            .filter(({ i }) => test(basename(filenames[i])))
            .sort((a, b) => a.depth - b.depth)[0]?.i;
    return shallowest(isTreeBundleMain) ?? shallowest(isFlatBundleMain) ?? 0;
};

type ImportFile = {
    filename: string;
    url?: string;
    contents?: File;
    handle?: FileSystemFileHandle;
    // the picked or dropped item this file came from, when it is an enclosing folder
    root?: FileSystemHandle;
};

// Remember what the user picked, dropped or launched for Import Recent. Files
// from one dropped folder share a root and count once; several files picked
// together that make up one model (unbundled SOG, LCC, PLY sequence) count once.
// Documents are tracked by Open Recent instead.
// only real handles can be stored: script-made stand-ins (objects with their own
// getFile function) cannot be cloned into IndexedDB
const isStorableHandle = (handle: FileSystemHandle) =>
    typeof FileSystemHandle !== 'undefined' && handle instanceof FileSystemHandle;

const addRecentImport = (entry: Omit<RecentImport, 'date'>) => {
    recentImports.add(entry).catch((error) => console.warn('Failed to record recent import', error));
};

const recordImports = (files: ImportFile[]) => {
    const roots = Array.from(new Set(files.map((f) => f.root ?? f.handle)));
    if (roots.length === 0 || roots.some((root) => !root || !isStorableHandle(root))) {
        // url loads, document layers and fallback reads have no handles
        return;
    }

    const filenames = files.map((f) => f.filename.toLowerCase());
    if (roots.length > 1 && (isPlySequence(filenames) || isBundle(filenames))) {
        addRecentImport({ name: files[findMainIndex(filenames)].filename, handles: roots });
    } else {
        roots
            .filter((root) => !root.name.toLowerCase().endsWith(documentExtension))
            .forEach((root) => addRecentImport({ name: root.name, handles: [root] }));
    }
};

// inria camera pose json entry
type CameraPose = {
    id?: string | number;
    img_name?: string;
    position?: number[];
    rotation?: number[][];
    fx?: number;
    fy?: number;
    width?: number;
    height?: number;
};

const vec = new Vec3();

// load inria camera poses from json file
const loadCameraPoses = async (file: ImportFile, events: Events) => {
    const response = new Response(file.contents);
    const json: CameraPose[] = await response.json();

    if (json.length > 0) {
        // sort entries by trailing number if it exists
        const sorter = (a: CameraPose, b: CameraPose) => {
            const avalue = a.id ?? a.img_name?.match(/\d*$/)?.[0];
            const bvalue = b.id ?? b.img_name?.match(/\d*$/)?.[0];
            return avalue && bvalue ? parseInt(avalue as string, 10) - parseInt(bvalue as string, 10) : 0;
        };

        const poses: Pose[] = [];
        json.sort(sorter).forEach((pose, i) => {
            if (
                Object.prototype.hasOwnProperty.call(pose, 'position') &&
                Object.prototype.hasOwnProperty.call(pose, 'rotation')
            ) {
                const p = new Vec3(pose.position);
                const z = new Vec3(pose.rotation[0][2], pose.rotation[1][2], pose.rotation[2][2]);

                // Use fixed offset along Z-axis direction instead of variable dot product
                vec.copy(z).mulScalar(10).add(p);

                // compute max FOV from intrinsics (vertical or horizontal, whichever is larger)
                let fov: number | undefined;
                if (pose.fx && pose.fy && pose.width && pose.height) {
                    const fovX = 2 * Math.atan(pose.width / (2 * pose.fx)) * (180 / Math.PI);
                    const fovY = 2 * Math.atan(pose.height / (2 * pose.fy)) * (180 / Math.PI);
                    fov = Math.max(fovX, fovY);
                }

                poses.push({
                    name: pose.img_name ?? `${file.filename}_${i}`,
                    frame: i,
                    position: new Vec3(-p.x, -p.y, p.z),
                    target: new Vec3(-vec.x, -vec.y, vec.z),
                    fov
                });
            }
        });

        if (poses.length > 0) {
            events.fire('camera.loadPoses', poses);
        }
    }
};

const removeExtension = (filename: string) => {
    return filename.substring(0, filename.length - path.getExtension(filename).length);
};

// https://colmap.github.io/format.html#images-txt
const loadImagesTxt = async (file: ImportFile, events: Events) => {
    const response = new Response(file.contents);
    const text = await response.text();

    // split into lines, remove comments and empty lines
    const poses = text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => !line.startsWith('#')) // remove comments
        .filter((_, i) => i % 2 === 0) // remove every second line
        .map((line, i) => {
            const parts = line.split(' ');
            if (parts.length !== 10) {
                return null;
            }
            const name = parts[9];
            const order = parseInt(removeExtension(name).match(/\d+$/)?.[0], 10);
            return {
                w: parseFloat(parts[1]),
                x: parseFloat(parts[2]),
                y: parseFloat(parts[3]),
                z: parseFloat(parts[4]),
                tx: parseFloat(parts[5]),
                ty: parseFloat(parts[6]),
                tz: parseFloat(parts[7]),
                name: name ?? `${file.filename}_${i}`,
                order: isFinite(order) ? order : i
            };
        })
        .filter((entry) => !!entry)
        .sort((a, b) => (a.order < b.order ? -1 : 1));

    const q = new Quat();
    const t = new Vec3();

    const cameraPoses = poses.map((pose, i) => {
        const { w, x, y, z, tx, ty, tz } = pose;

        q.set(x, y, z, w).normalize().invert();
        t.set(-tx, -ty, -tz);
        q.transformVector(t, t);

        q.transformVector(Vec3.BACK, vec);
        vec.mulScalar(10).add(t);

        return {
            name: pose.name,
            frame: i,
            position: new Vec3(-t.x, -t.y, t.z),
            target: new Vec3(-vec.x, -vec.y, vec.z)
        };
    });

    if (cameraPoses.length > 0) {
        events.fire('camera.loadPoses', cameraPoses);
    }
};

// initialize file handler events
const initFileHandler = (scene: Scene, events: Events, dropTarget: HTMLElement) => {
    const showLoadError = async (message: string, filename: string) => {
        await events.invoke('showPopup', {
            type: 'error',
            header: i18n.t('popup.error-loading'),
            message: `${message} while loading '${filename}'`
        });
    };

    // import splat model(s) - handles single files, SOG, and LCC formats
    const importSplatModel = async (files: ImportFile[], animationFrame: boolean, operation?: FileOperationOptions) => {
        try {
            const filenames = files.map((f) => f.filename.toLowerCase());

            const mainFile = files[findMainIndex(filenames)];
            const baseUrl = mainFile.url ? new URL('.', new URL(mainFile.url, window.location.href)).href : undefined;

            // Create file system with all local files, falling back to URL loading
            const fileSystem = new MappedReadFileSystem(baseUrl);
            files.forEach((f) => {
                if (f.contents) fileSystem.addFile(f.filename, f.contents, f.handle ?? null);
                // resolve against the page so relative URLs don't resolve against baseUrl again
                else if (f.url) fileSystem.addUrl(f.filename, new URL(f.url, window.location.href).href);
            });

            // Load by the supplied filename (mapped to its URL above) so it names
            // the splat, and multi-file containers resolve siblings against baseUrl
            const model = await scene.assetLoader.load(
                mainFile.filename,
                fileSystem,
                animationFrame,
                false,
                operation ? { lod: operation.lod } : undefined
            );
            if (!model) {
                // user cancelled the load
                return null;
            }
            model.resource.fileSources = fileSystem.sources;
            if (operation?.signal?.aborted) {
                model.destroy();
                checkCancelled(operation);
            }
            if (operation?.attach !== false) await scene.add(model);
            return model;
        } catch (error) {
            if (operation?.throwOnError) throw error;
            const displayName = files[0]?.filename ?? 'unknown';
            await showLoadError(error.message ?? error, displayName);
        }
    };

    // read and open a GSAF animated splat file
    const openGsaf = async (file: ImportFile) => {
        const bytes = file.contents
            ? await file.contents.arrayBuffer()
            : await (await fetch(new URL(file.url, window.location.href).href)).arrayBuffer();
        return GsafReader.open(new Uint8Array(bytes));
    };

    // import a GSAF animated splat file as a timeline sequence
    const importGsaf = async (file: ImportFile, operation?: FileOperationOptions) => {
        try {
            events.fire('sequence.setGsaf', await openGsaf(file), file.filename);
        } catch (error) {
            if (operation?.throwOnError) throw error;
            await showLoadError(error.message ?? error, file.filename);
        }
    };

    // Import every frame of an open GSAF as its own splat model, each decoded to a PLY
    // named like a PLY sequence frame: anim.gsaf gives anim_000.ply, anim_001.ply, ...
    // Stops at the first frame that fails or is cancelled.
    const importGsafFrames = async (reader: GsafReader, filename: string) => {
        const stem = filename.replace(/\.gsaf$/i, '');
        const digits = String(reader.frameCount - 1).length;
        for (let i = 0; i < reader.frameCount; i++) {
            const name = `${stem}_${String(i).padStart(digits, '0')}.ply`;
            let ply: ArrayBuffer;
            try {
                ply = reader.decodeFramePly(i);
            } catch (error) {
                await showLoadError(error.message ?? error, filename);
                return;
            }
            const model = await importSplatModel([{ filename: name, contents: new File([ply], name) }], false);
            if (!model) return;
        }
    };

    // figure out what the set of files are (ply sequence, document, sog set, ply) and then import them
    const importFiles = async (files: ImportFile[], animationFrame = false, operation?: FileOperationOptions) => {
        const filenames = files.map((f) => f.filename.toLowerCase());

        const result: Splat[] = [];

        if (isPlySequence(filenames)) {
            // handle ply sequence
            events.fire(
                'sequence.setPlyFrames',
                files.map((f) => f.contents)
            );
        } else if (isBundle(filenames)) {
            const model = await importSplatModel(files, animationFrame, operation);
            if (model) result.push(model);
        } else {
            // check for unrecognized file types
            for (let i = 0; i < filenames.length; i++) {
                const filename = filenames[i].toLowerCase();
                // a loose SOG texture (.webp) is accepted but has nothing to load
                const recognised =
                    isModelFile(filename) ||
                    filename.endsWith(animationExtension) ||
                    filename.endsWith(documentExtension) ||
                    isPosesFile(basename(filename)) ||
                    filename.endsWith('.webp');
                if (!recognised) {
                    if (operation?.throwOnError) throw new Error(`Unrecognized file type '${filename}'`);
                    await showLoadError('Unrecognized file type', filename);
                    return;
                }
            }

            // handle multiple files as independent imports
            for (let i = 0; i < files.length; i++) {
                const filename = filenames[i].toLowerCase();

                if (filename.endsWith(documentExtension)) {
                    // load ssproj document. doc.load expects a File (the zip
                    // reader needs its size), so wrap url fetches in one
                    const contents =
                        files[i].contents ?? new File([await (await fetch(files[i].url)).blob()], files[i].filename);
                    await events.invoke('doc.load', contents, files[i].handle);
                } else if (filename.endsWith(animationExtension)) {
                    // load gsaf animated sequence
                    await importGsaf(files[i], operation);
                } else if (isModelFile(filename)) {
                    // load gaussian splat model
                    const model = await importSplatModel([files[i]], animationFrame, operation);
                    if (model) result.push(model);
                } else if (filename.endsWith('images.txt')) {
                    // load colmap frames
                    await loadImagesTxt(files[i], events);
                } else if (filename.endsWith('.json')) {
                    // load inria camera poses
                    await loadCameraPoses(files[i], events);
                }
            }
        }

        if (!animationFrame && operation?.attach !== false) {
            recordImports(files);
        }

        return result;
    };

    // Import files the user picked or dropped. A single file or one multi-file
    // model loads directly; anything else is listed for the user to choose what to
    // import and whether each sequence or GSAF loads as a sequence or as separate
    // models. Each chosen group is imported, and so remembered for Import Recent, on
    // its own.
    const importWithReview = async (files: ImportFile[]) => {
        const groups = analyzeImport(files.map((f) => f.filename));
        if (!needsReview(files.length, groups)) {
            await importFiles(files);
            return;
        }

        // open each GSAF now, so its row can offer its frames as separate models and the
        // import reuses the reader; one that fails to open is reported and left out
        const readers = new Map<ImportGroup, GsafReader>();
        for (const group of groups.filter((g) => g.kind === 'animation')) {
            const file = files[group.files[0]];
            try {
                const reader = await openGsaf(file);
                readers.set(group, reader);
                group.frames = reader.frameCount;
            } catch (error) {
                await showLoadError(error.message ?? error, file.filename);
            }
        }
        const reviewed = groups.filter((g) => g.kind !== 'animation' || readers.has(g));

        try {
            if (!reviewed.length) return;
            const choices: ImportChoice[] | null = await events.invoke('show.importReview', reviewed);
            if (!choices?.length) return;

            for (const { group, separate } of choices) {
                const groupFiles = group.files.map((i) => files[i]);
                if (group.kind === 'bundle') {
                    // name the bundle's files relative to its folder, as a dropped folder is
                    await importFiles(
                        groupFiles.map((f) => ({ ...f, filename: f.filename.substring(group.dir.length) }))
                    );
                } else if (group.kind === 'animation') {
                    const [file] = groupFiles;
                    if (separate) {
                        await importGsafFrames(readers.get(group), file.filename);
                    } else {
                        // the sequence takes the reader over
                        events.fire('sequence.setGsaf', readers.get(group), file.filename);
                        readers.delete(group);
                    }
                    recordImports([file]);
                } else if (group.kind === 'sequence' && !separate) {
                    await importFiles(groupFiles);
                } else {
                    for (const file of groupFiles) {
                        await importFiles([file]);
                    }
                }
            }
        } finally {
            // release the readers no sequence took over
            readers.forEach((reader) => reader.destroy());
        }
    };

    events.function('import', (files: ImportFile[], animationFrame = false, operation?: FileOperationOptions) => {
        return importFiles(files, animationFrame, operation);
    });

    // import errors otherwise go unseen: the picker closes and nothing happens
    const showImportError = async (error: Error | string, filename?: string) => {
        console.error(error);
        const message = typeof error === 'string' ? error : (error.message ?? String(error));
        await events.invoke('showPopup', {
            type: 'error',
            header: i18n.t('popup.error-loading'),
            message: filename ? `${message} while loading '${filename}'` : message
        });
    };

    // A blocked read leaves a file without contents. Offer just those files again
    // through a plain file input and fill them in by name, keeping the rest of
    // the set in place so a multi-file model keeps its companions. Files picked
    // under other names are added. Resolves [] if the user declines.
    const recoverBlocked = async (files: ImportFile[]) => {
        const blocked = files.filter((f) => !f.contents);
        if (!blocked.length) return files;

        const names = blocked.map((f) => path.getBasename(f.filename));
        const picked = await repickBlocked(events, names.join("', '"), importAccept, true);
        if (!picked.length) return [];

        const byName = new Map(picked.map((file) => [file.name, file]));
        const recovered = files.flatMap((f) => {
            if (f.contents) return [f];
            const file = byName.get(path.getBasename(f.filename));
            if (!file) return [];
            byName.delete(file.name);
            // the handle cannot be read, so the file is not kept for Import Recent
            return [{ filename: f.filename, contents: file }];
        });
        return recovered.concat(Array.from(byName.values(), (file) => ({ filename: file.name, contents: file })));
    };

    // create a file selector element as fallback when showOpenFilePicker isn't available
    let fileSelector: HTMLInputElement;
    if (!window.showOpenFilePicker) {
        fileSelector = document.createElement('input');
        fileSelector.setAttribute('id', 'file-selector');
        fileSelector.setAttribute('type', 'file');
        fileSelector.setAttribute('accept', importAccept);
        fileSelector.setAttribute('multiple', 'true');

        fileSelector.onchange = () => {
            const files = [];
            for (let i = 0; i < fileSelector.files.length; i++) {
                const file = fileSelector.files[i];
                files.push({
                    filename: file.name,
                    contents: file
                });
            }
            importWithReview(files);
            fileSelector.value = '';
        };
        document.body.append(fileSelector);
    }

    // create the file drag & drop handler
    CreateDropHandler(dropTarget, events, (entries) => {
        importWithReview(
            entries.map((e) => {
                return {
                    filename: e.filename,
                    contents: e.file,
                    handle: e.handle,
                    root: e.root
                };
            })
        );
    });

    // get the list of visible splats containing gaussians
    const getSplats = () => {
        return (scene.getElementsByType(ElementType.splat) as Splat[])
            .filter((splat) => splat.visible)
            .filter((splat) => splat.numSplats > 0);
    };

    events.function('scene.allSplats', () => {
        return scene.getElementsByType(ElementType.splat) as Splat[];
    });

    events.function('scene.splats', () => {
        return getSplats();
    });

    events.function('scene.empty', () => {
        return getSplats().length === 0;
    });

    // Include the document archive as well as imported files, including hidden layers.
    events.function('scene.sourcesOf', (handle: FileSystemFileHandle) => {
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        return sourcesOf(
            splats.flatMap((splat) => splat.resource.fileSources).concat(events.invoke('doc.fileSources')),
            handle
        );
    });

    // Shared by document and splat writes. The document may exclude
    // its own archive source because an in-place save rebinds it afterwards.
    events.function(
        'scene.pickWriteTarget',
        async (
            location: FileSystemDirectoryHandle,
            filename: string,
            confirm: (handle: FileSystemFileHandle) => Promise<boolean>,
            exclude?: BlobReadSource
        ) => {
            const target = await pickWriteTarget(location, filename);
            if (target.exists) {
                const sources = ((await events.invoke('scene.sourcesOf', target.handle)) as BlobReadSource[]).filter(
                    (source) => source !== exclude
                );
                if (sources.length > 0) {
                    await events.invoke('showPopup', {
                        type: 'error',
                        header: i18n.t('popup.error'),
                        message: i18n.t('popup.overwrite-source')
                    });
                    return null;
                }
                if (!(await confirm(target.handle))) return null;
            }
            return target;
        }
    );

    events.function('scene.import', async () => {
        if (fileSelector) {
            fileSelector.click();
        } else {
            try {
                const handles = await window.showOpenFilePicker({
                    id: 'SuperSplatFileImport',
                    multiple: true,
                    excludeAcceptAllOption: false,
                    types: [
                        allImportTypes,
                        filePickerTypes.ply,
                        filePickerTypes.compressedPly,
                        filePickerTypes.splat,
                        filePickerTypes.sog,
                        filePickerTypes.lcc,
                        filePickerTypes.ksplat,
                        filePickerTypes.spz,
                        filePickerTypes.gsaf,
                        filePickerTypes.indexTxt
                    ]
                });

                // read every picked file; a blocked one stays without contents
                const files: ImportFile[] = [];
                for (const handle of handles) {
                    try {
                        files.push({ filename: handle.name, contents: await readHandle(handle), handle });
                    } catch (error) {
                        if (!(error instanceof FileReadBlockedError)) throw error;
                        files.push({ filename: handle.name, handle });
                    }
                }

                const readable = await recoverBlocked(files);
                if (readable.length) await importWithReview(readable);
            } catch (error) {
                if (error.name !== 'AbortError') {
                    await showImportError(error);
                }
            }
        }
    });

    // import a recent entry again, restoring read access to its items first
    events.function('scene.importRecent', async (entry: RecentImport) => {
        try {
            for (const handle of entry.handles) {
                if (
                    (await handle.queryPermission({ mode: 'read' })) !== 'granted' &&
                    (await handle.requestPermission({ mode: 'read' })) !== 'granted'
                ) {
                    return;
                }
            }

            const files = (await resolveHandleFiles(entry.handles, true)).map((f) => {
                return {
                    filename: f.filename,
                    contents: f.file,
                    handle: f.handle,
                    root: f.root
                };
            });
            const readable = await recoverBlocked(files);
            if (readable.length) await importWithReview(readable);
        } catch (error) {
            if (error.name !== 'AbortError') {
                await showLoadError(error.message ?? error, entry.name);
            }
        }
    });

    // open a folder
    events.function('scene.openAnimation', async () => {
        try {
            const handle = await window.showDirectoryPicker({
                id: 'SuperSplatFileOpenAnimation',
                mode: 'readwrite'
            });

            if (handle) {
                const files = [];
                for await (const value of handle.values()) {
                    if (value.kind === 'file') {
                        const file = await value.getFile();
                        if (file.name.toLowerCase().endsWith('.ply')) {
                            files.push(file);
                        }
                    }
                }
                events.fire('sequence.setPlyFrames', files);
            }
        } catch (error) {
            if (error.name !== 'AbortError') {
                console.error(error);
            }
        }
    });

    // The saved export folder must never stop the export dialog opening: a
    // damaged IndexedDB or a folder on an unreachable drive (network share,
    // unplugged disk) can leave these calls pending forever, without an error.
    const exportStorageTimeoutMs = 2000;
    const withTimeout = <T>(promise: Promise<T>, fallback: T) => {
        return Promise.race([
            promise,
            new Promise<T>((resolve) => {
                setTimeout(() => resolve(fallback), exportStorageTimeoutMs);
            })
        ]);
    };

    let exportSettings: ExportSettings = {};
    const exportSettingsReady = withTimeout(loadExportSettings(), null)
        .then((settings) => {
            if (settings) {
                exportSettings = settings;
            } else {
                console.warn('Export settings took too long to restore');
            }
        })
        .catch((error) => {
            console.warn('Export settings could not be restored', error);
        });

    const persistExportSettings = () =>
        saveExportSettings(exportSettings).catch((error) => {
            console.warn('Export settings could not be saved', error);
        });

    events.function('scene.pickExportDirectory', async (reuse = false) => {
        await exportSettingsReady;
        try {
            if (reuse && exportSettings.directory) {
                await exportSettings.directory.requestPermission({ mode: 'readwrite' });
                return await events.invoke('scene.getExportDirectory');
            }

            exportSettings.directory = await window.showDirectoryPicker({
                id: 'SuperSplatFileExport',
                mode: 'readwrite',
                startIn: exportSettings.directory
            });
            // Not awaited: a stuck store must not hold up the picked folder.
            persistExportSettings();
            return exportSettings.directory;
        } catch (error) {
            if (error.name !== 'AbortError') {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('popup.error'),
                    message: `${error.message ?? error}`
                });
            }
            return null;
        }
    });

    // Whether the saved folder can be written to now.
    const checkExportDirectory = async (directory: FileSystemDirectoryHandle) => {
        try {
            const permission = await directory.queryPermission({ mode: 'readwrite' });
            if (permission !== 'granted') return permission === 'prompt' ? 'prompt' : 'unavailable';
            // A saved handle can outlive the folder it refers to.
            await directory.values().next();
            return 'granted';
        } catch {
            return 'unavailable';
        }
    };

    events.function('scene.getExportDirectory', async () => {
        await exportSettingsReady;
        const directory = exportSettings.directory;
        if (!directory) return undefined;

        const status = await withTimeout(checkExportDirectory(directory), 'timeout');
        switch (status) {
            case 'granted':
                return directory;
            case 'prompt':
                // Keep the handle so the folder button can restore access.
                return undefined;
            case 'timeout':
                // Forget the folder for this session only, so the folder button
                // opens the picker; it may be reachable again next time.
                exportSettings.directory = undefined;
                return undefined;
            default:
                exportSettings.directory = undefined;
                persistExportSettings();
                return undefined;
        }
    });

    const showExportError = async (error: Error) => {
        if (error.name !== 'AbortError') {
            console.error(error);
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('popup.error'),
                message: `${error.message ?? error}`
            });
        }
    };

    // Write the scene with the export dialog's choices: to the picked file or,
    // without the File System Access API, as a download. Returns true when written.
    const exportScene = async (exportType: ExportType, choices: ExportChoices, fileTarget?: WriteTarget) => {
        const options = buildExportOptions(events, exportType, choices);

        const fileType: FileType =
            exportType === 'viewer'
                ? options.viewerExportSettings!.type === 'zip'
                    ? 'packageViewer'
                    : 'htmlViewer'
                : exportType === 'ply'
                  ? options.compressedPly
                      ? 'compressedPly'
                      : 'ply'
                  : exportType === 'sog'
                    ? 'sog'
                    : exportType === 'spz'
                      ? 'spz'
                      : 'splat';

        if (!fileTarget) {
            return (await events.invoke('scene.write', fileType, options)) as boolean;
        }

        let written = false;
        try {
            try {
                written = await events.invoke(
                    'scene.write',
                    fileType,
                    options,
                    await fileTarget.handle.createWritable()
                );
            } finally {
                if (!written) await fileTarget.discard?.();
            }
        } catch (error) {
            await showExportError(error);
        }
        return written;
    };

    // the last successful export, so it can be repeated with the same choices
    let lastExport: { exportType: ExportType; choices: ExportChoices; directory?: FileSystemDirectoryHandle } = null;

    const setLastExport = (value: typeof lastExport) => {
        lastExport = value;
        events.fire('scene.lastExport', lastExport);
    };

    events.on('scene.clear', () => {
        setLastExport(null);
    });

    // One export at a time: the progress overlays don't take focus, so the
    // re-export shortcut could otherwise start a second write mid-export.
    let exporting = false;

    events.function('scene.export', async (exportType: ExportType) => {
        if (exporting) return;
        exporting = true;
        try {
            const splats = getSplats();
            const hasFilePicker = !!window.showDirectoryPicker;

            await exportSettingsReady;
            const directory = hasFilePicker ? await events.invoke('scene.getExportDirectory') : undefined;

            const result = (await events.invoke(
                'show.exportPopup',
                exportType,
                splats.map((s) => s.name),
                { directory }
            )) as ExportDialogResult;

            // return if user cancelled
            if (!result) {
                return;
            }

            const { directory: exportDirectory, fileTarget, ...choices } = result;
            if (await exportScene(exportType, choices, fileTarget)) {
                setLastExport({ exportType, choices, directory: exportDirectory });
            }
        } finally {
            exporting = false;
        }
    });

    // Repeat the last export against the current scene, overwriting its file.
    // A file the scene still reads from is refused as usual.
    events.on('scene.reexport', async () => {
        if (exporting || !lastExport || getSplats().length === 0) return;
        exporting = true;
        try {
            const { exportType, choices, directory } = lastExport;
            let fileTarget: WriteTarget;
            if (directory) {
                fileTarget = await events.invoke('scene.pickWriteTarget', directory, choices.filename, () =>
                    Promise.resolve(true)
                );
                if (!fileTarget) return;
            }
            await exportScene(exportType, choices, fileTarget);
        } catch (error) {
            await showExportError(error);
        } finally {
            exporting = false;
        }
    });

    events.function(
        'scene.write',
        async (
            fileType: FileType,
            options: SceneExportOptions,
            stream?: FileSystemWritableFileStream,
            operation?: FileOperationOptions
        ) => {
            // SOG, SPZ and viewer exports have their own progress UI, other formats use spinner
            const useSpinner =
                fileType !== 'sog' && fileType !== 'spz' && fileType !== 'htmlViewer' && fileType !== 'packageViewer';

            if (useSpinner) {
                events.fire('startSpinner');
            }

            try {
                // setTimeout so spinner/progress has a chance to activate
                await new Promise<void>((resolve) => {
                    setTimeout(resolve);
                });

                const { filename, splatIdx, serializeSettings, viewerExportSettings } = options;
                // exports are tagged with the model the view renders
                serializeSettings.antiAlias = events.invoke('view.antiAlias');

                // Create FileSystem for output
                const fs = new BrowserFileSystem(filename, stream, operation?.signal);

                checkCancelled(operation);
                const splats = operation?.splats ?? (splatIdx === 'all' ? getSplats() : [getSplats()[splatIdx]]);

                switch (fileType) {
                    case 'ply':
                        await writeSplatFile(
                            splats,
                            serializeSettings,
                            'ply',
                            'output.ply',
                            { plyInriaLayout: options.inriaPly },
                            fs
                        );
                        break;
                    case 'compressedPly':
                        serializeSettings.minOpacity = 1 / 255;
                        serializeSettings.removeInvalid = true;
                        await writeSplatFile(
                            splats,
                            serializeSettings,
                            'compressed-ply',
                            'output.compressed.ply',
                            {},
                            fs
                        );
                        break;
                    case 'splat':
                        await writeSplatFile(splats, serializeSettings, 'splat', 'output.splat', {}, fs);
                        break;
                    case 'sog': {
                        const sogSettings: SogSettings = {
                            ...serializeSettings,
                            minOpacity: 1 / 255,
                            removeInvalid: true,
                            iterations: options.sogIterations ?? 10,
                            events
                        };
                        await serializeSog(splats, sogSettings, fs);
                        break;
                    }
                    case 'spz': {
                        const spzSettings: SpzSettings = {
                            ...serializeSettings,
                            minOpacity: 1 / 255,
                            removeInvalid: true,
                            version: options.spzVersion ?? 4,
                            events
                        };
                        await serializeSpz(splats, spzSettings, fs);
                        break;
                    }
                    case 'htmlViewer':
                    case 'packageViewer':
                        await serializeViewer(splats, serializeSettings, { ...viewerExportSettings!, events }, fs);
                        break;
                }
                return true;
            } catch (error) {
                // Release the writable stream before a newly created target is removed.
                await stream?.abort().catch(() => {
                    /* the writer may already have aborted */
                });
                if (operation?.throwOnError) throw error;
                if (error instanceof WebGPUUnavailableError) {
                    await events.invoke('showPopup', {
                        type: 'error',
                        header: i18n.t('popup.error'),
                        message: i18n.t('popup.webgpu-unavailable')
                    });
                } else if (error instanceof GpuDeviceLostError) {
                    await events.invoke('showPopup', {
                        type: 'error',
                        header: i18n.t('popup.error'),
                        message: i18n.t('popup.gpu-device-lost')
                    });
                } else {
                    const message = error instanceof Error ? error.message : String(error);
                    await events.invoke('showPopup', {
                        type: 'error',
                        header: i18n.t('popup.error'),
                        message: `${message} while saving file`
                    });
                }
                return false;
            } finally {
                if (useSpinner) {
                    events.fire('stopSpinner');
                }
            }
        }
    );
};

export { initFileHandler };
export type { FileType, FileOperationOptions };
