import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';

type ExportsAndSideEffects = {
    exports: Array<string>;
    sideEffects: Array<string>;
}

type ExportsAndSideEffectsMap = {
    exports: Record<string, string>;
    sideEffects: Record<string, string>;
}

class ParserUtils {

    /**
    * It extracts exports and side effects from a file
    * @param filePath - file path to analyze
    * @returns an object containing the discovered exports and side effects
    */
    static getExportsAndSideEffects(filePath: string): ExportsAndSideEffects {
        const content = fs.readFileSync(filePath, 'utf-8');
        const exports = new Set<string>();
        const sideEffects = new Set<string>();

        // Default export
        if (/export\s+default\s+/g.test(content)) {
            exports.add('default');
        }

        // Named export
        const namedExports = content.match(/export\s+{([^}]+)}/g);
        if (namedExports) {
            namedExports.forEach(exp => {
                //@ts-ignore
                exp.replace(/export\s+{([^}]+)}/, (_, group) => {
                    group.split(',').forEach((e: string) => exports.add(e.trim()));
                });
            });
        }

        // Other export
        const individualExports = content.match(/export\s+(const|let|var|function|class)\s+([a-zA-Z0-9_]+)/g);
        if (individualExports) {
            individualExports.forEach(exp => {
                //@ts-ignore
                exp.replace(/export\s+(const|let|var|function|class)\s+([a-zA-Z0-9_]+)/, (_, __, name) => {
                    exports.add(name);
                });
            });
        }

        // Component.prototype.method
        const prototypeMatches = content.match(/(\w+)\.prototype\.(\w+)\s*=/g);
        if (prototypeMatches) {
            prototypeMatches.forEach(prototype => {
                const methodName = prototype.match(/\.prototype\.(\w+)/)![1];
                sideEffects.add(methodName);
            })
        }

        // Object.defineProperty(Class.prototype, "method", { })'
        const definePropertyMatches = content.match(/Object\.defineProperty\(\s*(\w+)\.prototype\s*,\s*["'](\w+)["']/g);
        if (definePropertyMatches) {
            definePropertyMatches.forEach(prototype => {
                const methodName = prototype.match(/Object\.defineProperty\(\s*\w+\.prototype\s*,\s*["'](\w+)["']/)![1];
                sideEffects.add(methodName);
            })
        }

        return {
            exports: Array.from(exports),
            sideEffects: Array.from(sideEffects)
        }
    }

    /**
    * It returns the module to import for the exports and side effects found in a file.
    * Babylon.js splits some modules into side-effect-free files and a wrapper with the same name:
    * - X.pure (after PR #18441, https://github.com/BabylonJS/Babylon.js/pull/18441) holds the implementation;
    * - X.core holds prototype extensions inside functions (e.g. AddAnimationExtensions in Animations/animatable.core),
    *   so importing it only declares them;
    * - the wrapper X re-exports them (`export * from "./X.pure"` or `"./X.core"`) and calls Register*(),
    *   so importing it makes the exports available and actually registers the side effects.
    * Exports and side effects found in X.pure and X.core are therefore mapped to the wrapper X, if it exists and
    * references them. Otherwise (e.g. versions without these files) the file itself is used, as before.
    * @param filePath - file containing the exports and side effects
    * @param importPath - import path of the file (es. "@babylonjs/core/Animations/animatable.core")
    * @returns the import path of the module to import
    */
    static resolveRegisteringModule(filePath: string, importPath: string): string {
        const match = importPath.match(/^(.*)\.(pure|core)$/);
        if (!match) {
            return importPath;
        }
        const [, wrapperImportPath, kind] = match;
        const fileName = path.basename(filePath).replace(/\.(pure|core)\.(js|mjs|ts)$/, '');
        const wrapperFile = filePath.replace(/\.(pure|core)\.(js|mjs|ts)$/, '.$2');
        if (!fs.existsSync(wrapperFile)) {
            return importPath;
        }
        const wrapperContent = fs.readFileSync(wrapperFile, 'utf-8');
        // a wrapper always references its .pure file (directly) or its .core file (directly or through .pure)
        const references = [`./${fileName}.${kind}`, `./${fileName}.pure`];
        return references.some(reference => wrapperContent.includes(reference)) ? wrapperImportPath : importPath;
    }

    /**
    * It scans a directory and it creates a map of exports and side effects
    * @param dir - directory to scan
    * @param exportsMap - exports map to populate 
    * @param sideEffectsMap - side effects map to populate
    * @param pkgRoot - package root (real path or symlinked path if the consumer is using npm/yarn link)
    * @param pkgName - package name (es. "@babylonjs/core")
    */
    static scanDirectory(
        dir: string,
        exportsMap: Record<string, string>,
        sideEffectsMap: Record<string, string>,
        pkgRoot: string,
        pkgName: string
    ): void {
        const files = fs.readdirSync(dir);
        files.forEach(file => {
            const fullPath = path.join(dir, file);
            if (fs.statSync(fullPath).isDirectory()) {
                this.scanDirectory(fullPath, exportsMap, sideEffectsMap, pkgRoot, pkgName);
            } else if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.ts')) {
                const rel = path.relative(pkgRoot, fullPath).replace(/\.(js|mjs|ts)$/, '');
                const importPath = path.posix.join(pkgName, rel.split(path.sep).join('/'));
                const { exports, sideEffects } = this.getExportsAndSideEffects(fullPath);
                const resolvedPath = this.resolveRegisteringModule(fullPath, importPath);
                exports.forEach(exp => {
                    exportsMap[exp] = resolvedPath;
                });
                const sideEffectPath = resolvedPath;
                sideEffects.forEach(sideEffect => {
                    sideEffectsMap[sideEffect] = sideEffectPath;
                })
            }
        });
    }

    /**
    * High level function used to generate the maps of exports and side effects for a given module
    * @param moduleName - module name to analyze
    * @returns an object containing the discovered exports and side effects maps
    */
    static generateExportsAndSideEffects(moduleName: string): ExportsAndSideEffectsMap {

        const resolveFrom = process.cwd();
        const requireFromCaller = createRequire(path.join(resolveFrom, 'package.json'));
        let pkgJsonPath: string;
        try {
            pkgJsonPath = requireFromCaller.resolve(`${moduleName}/package.json`);
        } catch {
            console.error(`The module "${moduleName}" doesn't exist or cannot be resolved from ${resolveFrom}.`);
            return { exports: {}, sideEffects: {} };
        }
        const modulePath = fs.realpathSync(path.dirname(pkgJsonPath));
        const exportsMap: Record<string, string> = {};
        const sideEffectsMap: Record<string, string> = {};
        this.scanDirectory(modulePath, exportsMap, sideEffectsMap, modulePath, moduleName);
        return {
            exports: exportsMap,
            sideEffects: sideEffectsMap
        }
    }
}

export default ParserUtils;