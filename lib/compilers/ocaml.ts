// Copyright (c) 2018, Eugen Bulavin
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright notice,
//       this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.

import fs from 'node:fs';
import path from 'node:path';

import type {PreliminaryCompilerInfo} from '../../types/compiler.interfaces.js';
import type {ParseFiltersAndOutputOptions} from '../../types/features/filters.interfaces.js';
import type {SelectedLibraryVersion} from '../../types/libraries/libraries.interfaces.js';
import {BaseCompiler} from '../base-compiler.js';
import {CompilationEnvironment} from '../compilation-env.js';
import {logger} from '../logger.js';
import {PascalParser} from './argument-parsers.js';

/** One findlib package inside a library's Conan package, as written by the infra OCaml library builder. */
export interface OCamlFindlibPackage {
    name: string;
    // 'lib/<dir>' inside the Conan package, or '+<dir>' / '+' for packages shipped with the compiler
    dir: string;
    // Native archives in link order: package-relative paths, or bare names for compiler-shipped packages
    archives: string[];
    linkopts?: string[];
}

export interface OCamlLibraryMetadata {
    opam_package: string;
    version: string;
    findlib_packages: string[];
    // All findlib packages needed, dependencies first
    packages: OCamlFindlibPackage[];
}

type ResolvedOCamlPackage = {libDir: string; pkg: OCamlFindlibPackage};

export class OCamlCompiler extends BaseCompiler {
    static get key() {
        return 'ocaml';
    }

    constructor(compilerInfo: PreliminaryCompilerInfo, env: CompilationEnvironment) {
        super(compilerInfo, env);
        // override output base because ocaml's -S -o has different semantics.
        // namely, it outputs a full binary exe to the supposed asm dump.
        // with this override and optionsForFilter override, that pecularity..
        // ..is bypassed entirely.
        this.outputFilebase = 'example';
    }

    override getSharedLibraryPathsAsArguments() {
        return [];
    }

    readLibraryMetadata(libDir: string): OCamlLibraryMetadata | null {
        // prepareArguments is synchronous; the packages were downloaded by setupBuildEnvironment just before
        const metadataPath = path.join(libDir, 'metadata.json');
        try {
            return JSON.parse(fs.readFileSync(metadataPath, 'utf-8')) as OCamlLibraryMetadata;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.warn(`Failed to read OCaml library metadata ${metadataPath}: ${e}`);
            }
            return null;
        }
    }

    /**
     * Findlib packages of all the selected libraries, in link order. Libraries often share dependencies, and each
     * Conan package carries its own copy of them, so a package is only taken from the first library that has it;
     * linking it twice would make ocamlopt complain about modules being defined more than once.
     */
    resolveLibraryPackages(libraries: SelectedLibraryVersion[], dirPath: string): ResolvedOCamlPackage[] {
        const seen = new Set<string>();
        const resolved: ResolvedOCamlPackage[] = [];
        for (const selectedLib of libraries) {
            if (!this.findLibVersion(selectedLib)) continue;
            const libDir = path.join(dirPath, selectedLib.id);
            const metadata = this.readLibraryMetadata(libDir);
            if (!metadata) continue;
            for (const pkg of metadata.packages) {
                if (seen.has(pkg.name)) continue;
                seen.add(pkg.name);
                resolved.push({libDir, pkg});
            }
        }
        return resolved;
    }

    private static isCompilerShipped(ref: string) {
        return ref.startsWith('+');
    }

    override getIncludeArguments(libraries: SelectedLibraryVersion[], dirPath: string): string[] {
        const includes: string[] = [];
        const added = new Set<string>();
        for (const {libDir, pkg} of this.resolveLibraryPackages(libraries, dirPath)) {
            // '+' alone is the stdlib, which is always on the load path
            if (pkg.dir === '+') continue;
            const dir = OCamlCompiler.isCompilerShipped(pkg.dir) ? pkg.dir : path.join(libDir, pkg.dir);
            if (added.has(dir)) continue;
            added.add(dir);
            includes.push('-I', dir);
        }

        // Libraries configured with plain paths rather than Conan packages
        const withoutMetadata = libraries.filter(lib => !this.readLibraryMetadata(path.join(dirPath, lib.id)));
        return includes.concat(super.getIncludeArguments(withoutMetadata, dirPath));
    }

    protected override getLibLinkInfo(
        filters: ParseFiltersAndOutputOptions,
        libraries: SelectedLibraryVersion[],
        toolchainPath: string | undefined,
        dirPath: string,
    ) {
        const info = super.getLibLinkInfo(filters, libraries, toolchainPath, dirPath);
        if (!filters.binary) return info;

        const archives = this.resolveLibraryPackages(libraries, dirPath).flatMap(({libDir, pkg}) => [
            ...(pkg.linkopts || []),
            ...pkg.archives.map(archive =>
                OCamlCompiler.isCompilerShipped(pkg.dir) ? archive : path.join(libDir, archive),
            ),
        ]);
        return {...info, staticLibLinks: archives.concat(info.staticLibLinks)};
    }

    override orderArguments(
        options: string[],
        inputFilename: string,
        libIncludes: string[],
        libOptions: string[],
        libPaths: string[],
        libLinks: string[],
        userOptions: string[],
        staticLibLinks: string[],
    ) {
        // ocamlopt links files in command line order, so library archives must come before the user's module
        return options.concat(userOptions, libIncludes, libOptions, libPaths, libLinks, staticLibLinks, [
            this.filename(inputFilename),
        ]);
    }

    override optionsForFilter(filters: ParseFiltersAndOutputOptions, outputFileName: string) {
        const options = ['-g'];
        if (filters.binary) {
            options.unshift('-o', outputFileName);
        } else {
            options.unshift('-S', '-c');
        }
        return options;
    }

    override getArgumentParserClass() {
        return PascalParser;
    }
}
