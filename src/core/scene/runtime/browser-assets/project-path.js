import posix from 'path-browserify';

const slash = value => value.replace(/\\/g, '/');
const windowsRoot = value => /^(?:[A-Za-z]:(?=\/)|\/\/[^/]+\/[^/]+(?=\/|$))/.exec(value)?.[0] ?? '';

function splitRoot(value) {
    const normalized = slash(value);
    const root = windowsRoot(normalized);
    return [root, root ? normalized.slice(root.length) || '/' : normalized];
}

export function createProjectPath(projectPath) {
    const cwd = slash(projectPath || '/');
    const normalize = value => {
        const [root, path] = splitRoot(value);
        return root + posix.normalize(path);
    };
    const resolve = (...segments) => {
        let resolved = cwd;
        for (const segment of segments.map(slash)) {
            if (windowsRoot(segment)) {
                resolved = segment;
            } else if (segment.startsWith('/')) {
                resolved = windowsRoot(resolved) + segment;
            } else if (segment) {
                resolved += '/' + segment;
            }
        }
        const [root, path] = splitRoot(resolved);
        return root + posix.resolve('/', path);
    };

    // Keep Windows volume roots outside the POSIX operations so '..' stays on the volume.
    return {
        sep: posix.sep,
        delimiter: posix.delimiter,
        normalize,
        resolve,
        join: (...segments) => normalize(segments.map(slash).filter(Boolean).join('/')),
        isAbsolute: value => {
            const [root, path] = splitRoot(value);
            return !!root || posix.isAbsolute(path);
        },
        relative: (from, to) => {
            const [fromRoot, fromPath] = splitRoot(resolve(from));
            const [toRoot, toPath] = splitRoot(resolve(to));
            return fromRoot.toLowerCase() === toRoot.toLowerCase()
                ? posix.relative(fromPath, toPath)
                : toRoot + toPath;
        },
        dirname: value => {
            const [root, path] = splitRoot(value);
            return root + posix.dirname(path);
        },
        basename: (value, extension) => posix.basename(splitRoot(value)[1], extension),
        extname: value => posix.extname(splitRoot(value)[1]),
    };
}
