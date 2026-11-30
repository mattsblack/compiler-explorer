// Copyright (c) 2026, Compiler Explorer Authors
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

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';

import {BuildEnvSetupCeConanOCamlDirect} from '../lib/buildenvsetup/ceconan-ocaml.js';
import {CompilationEnvironment} from '../lib/compilation-env.js';
import {OCamlCompiler, OCamlLibraryMetadata} from '../lib/compilers/ocaml.js';
import {LanguageKey} from '../types/languages.interfaces.js';
import {makeCompilationEnvironment, makeFakeCompilerInfo, makeFakeParseFiltersAndOutputOptions} from './utils.js';

const languages = {
    ocaml: {id: 'ocaml' as LanguageKey},
};

function fakeLibrary(id: string) {
    return {
        id,
        name: id,
        versions: {v1: {version: '1.0', path: [], options: [], alias: [], liblink: [], staticliblink: [], libpath: []}},
    };
}

async function writeMetadata(dir: string, libId: string, metadata: Partial<OCamlLibraryMetadata>) {
    const libDir = path.join(dir, libId);
    await fsp.mkdir(libDir, {recursive: true});
    await fsp.writeFile(
        path.join(libDir, 'metadata.json'),
        JSON.stringify({opam_package: libId, version: '1.0', findlib_packages: [libId], ...metadata}),
    );
}

describe('OCaml libraries', () => {
    let ce: CompilationEnvironment;
    let tempDir: string;
    let compiler: OCamlCompiler;

    beforeAll(() => {
        ce = makeCompilationEnvironment({languages});
    });

    beforeEach(async () => {
        tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ce-ocaml-test-'));
        compiler = new OCamlCompiler(
            makeFakeCompilerInfo({exe: '/opt/compiler-explorer/ocaml-5.2.0/bin/ocamlopt', lang: languages.ocaml.id}),
            ce,
        );
        (compiler as any).supportedLibraries = {
            yojson: fakeLibrary('yojson'),
            fmt: fakeLibrary('fmt'),
            plain: {
                id: 'plain',
                versions: {
                    v1: {
                        version: '1.0',
                        path: ['/some/path'],
                        options: [],
                        alias: [],
                        liblink: [],
                        staticliblink: [],
                        libpath: [],
                    },
                },
            },
        };

        await writeMetadata(tempDir, 'yojson', {
            packages: [
                {name: 'seq', dir: 'lib/seq', archives: []},
                {name: 'unix', dir: '+unix', archives: ['unix.cmxa']},
                {name: 'yojson', dir: 'lib/yojson', archives: ['lib/yojson/yojson.cmxa']},
            ],
        });
        await writeMetadata(tempDir, 'fmt', {
            packages: [
                {name: 'unix', dir: '+unix', archives: ['unix.cmxa']},
                {name: 'str', dir: '+', archives: ['str.cmxa']},
                {name: 'fmt', dir: 'lib/fmt', archives: ['lib/fmt/fmt.cmxa'], linkopts: ['-cclib', '-lfoo']},
            ],
        });
    });

    afterEach(async () => {
        await fsp.rm(tempDir, {recursive: true, force: true});
    });

    const yojson = {id: 'yojson', version: 'v1'};
    const fmt = {id: 'fmt', version: 'v1'};

    it('adds include dirs for every findlib package once', () => {
        expect(compiler.getIncludeArguments([yojson, fmt], tempDir)).toEqual([
            '-I',
            path.join(tempDir, 'yojson', 'lib/seq'),
            '-I',
            '+unix',
            '-I',
            path.join(tempDir, 'yojson', 'lib/yojson'),
            '-I',
            path.join(tempDir, 'fmt', 'lib/fmt'),
        ]);
    });

    it('falls back to configured paths for libraries without metadata', () => {
        expect(compiler.getIncludeArguments([{id: 'plain', version: 'v1'}], tempDir)).toEqual(['-I/some/path']);
    });

    it('ignores libraries this compiler does not know', () => {
        expect(compiler.getIncludeArguments([{id: 'unknown', version: 'v1'}], tempDir)).toEqual([]);
    });

    it('puts includes but no archives before the source when producing assembly', () => {
        const args = compiler.prepareArguments(
            [],
            makeFakeParseFiltersAndOutputOptions({binary: false}),
            {},
            path.join(tempDir, 'example.ml'),
            path.join(tempDir, 'output.s'),
            [yojson],
            [],
        );
        expect(args.at(-1)).toEqual(path.join(tempDir, 'example.ml'));
        expect(args).toContain('+unix');
        expect(args.some(arg => arg.endsWith('.cmxa'))).toBe(false);
    });

    it('links archives in order, deduplicated, before the source', () => {
        const args = compiler.prepareArguments(
            ['-O3'],
            makeFakeParseFiltersAndOutputOptions({binary: true}),
            {},
            path.join(tempDir, 'example.ml'),
            path.join(tempDir, 'output.s'),
            [yojson, fmt],
            [],
        );
        const archives = args.filter(arg => arg.endsWith('.cmxa') || arg.startsWith('-l') || arg === '-cclib');
        expect(archives).toEqual([
            'unix.cmxa',
            path.join(tempDir, 'yojson', 'lib/yojson/yojson.cmxa'),
            'str.cmxa',
            '-cclib',
            '-lfoo',
            path.join(tempDir, 'fmt', 'lib/fmt/fmt.cmxa'),
        ]);
        expect(args.at(-1)).toEqual(path.join(tempDir, 'example.ml'));
        expect(args.indexOf('-O3')).toBeLessThan(args.indexOf('unix.cmxa'));
    });

    it('treats unreadable metadata as no metadata', async () => {
        await fsp.writeFile(path.join(tempDir, 'yojson', 'metadata.json'), 'not json');
        expect(compiler.getIncludeArguments([yojson], tempDir)).toEqual([]);
    });
});

describe('ceconan-ocaml build environment', () => {
    it('uses x86_64 and ocaml_-prefixed lookup names', async () => {
        const ce = makeCompilationEnvironment({languages});
        const setup = new BuildEnvSetupCeConanOCamlDirect(
            makeFakeCompilerInfo({
                exe: '/dev/null',
                lang: languages.ocaml.id,
                compilerType: 'ocaml',
                buildenvsetup: {id: 'ceconan-ocaml', props: (name: string, def?: any) => def},
            }),
            ce,
        );
        await setup.initialise(async () => {
            throw new Error('should not probe the compiler');
        });
        const key = {options: []} as any;
        expect(setup.getTarget(key)).toEqual('x86_64');
        expect(setup.getLibcxx(key)).toEqual('');

        const props = await setup.getConanBuildProperties(key, 'Debug');
        expect(props.compiler).toEqual('ocaml');
        expect(props.arch).toEqual('x86_64');
    });
});
