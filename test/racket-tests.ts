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

import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import {CompilationEnvironment} from '../lib/compilation-env.js';
import {RacketCompiler} from '../lib/compilers/racket.js';
import {makeCompilationEnvironment, makeFakeCompilerInfo, makeFakeParseFiltersAndOutputOptions} from './utils.js';

const languages = {
    racket: {id: 'racket' as const, extensions: ['.rkt']},
};

function execResult(overrides: Record<string, any>) {
    return {code: 0, stdout: '', stderr: '', execTime: 7, ...overrides} as any;
}

function checkBalanced(script: string) {
    let depth = 0;
    let inString = false;
    for (let i = 0; i < script.length; i++) {
        const c = script[i];
        if (inString) {
            if (c === '\\') i++;
            else if (c === '"') inString = false;
        } else if (c === '"') {
            inString = true;
        } else if (c === '(' || c === '[') {
            depth++;
        } else if (c === ')' || c === ']') {
            depth--;
            expect(depth).toBeGreaterThanOrEqual(0);
        }
    }
    expect(inString).toBe(false);
    expect(depth).toBe(0);
}

describe('Racket', () => {
    let env: CompilationEnvironment;

    beforeAll(() => {
        env = makeCompilationEnvironment({
            languages,
            props: {
                'compiler.racketbc.raco': '/opt/racket-bc/bin/raco',
                'compiler.racketbc.bcDisassemble': true,
                'compiler.racketcs.raco': '/opt/racket-cs/bin/raco',
            },
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function makeCompiler(id: string, exe: string) {
        return new RacketCompiler(makeFakeCompilerInfo({id, exe, lang: languages.racket.id}), env);
    }

    const filters = makeFakeParseFiltersAndOutputOptions({});

    describe('BC disassembly script', () => {
        it('is balanced and embeds the source path as a string literal', () => {
            const script = RacketCompiler.bcDisassembleScript('/tmp/dir with "quotes"/example.rkt');
            checkBalanced(script);
            expect(script).toContain('(string->path "/tmp/dir with \\"quotes\\"/example.rkt")');
        });

        it('bounds how long the program may run while loading', () => {
            expect(RacketCompiler.bcDisassembleScript('/tmp/example.rkt')).toMatch(/\(sync\/timeout \d+ loader\)/);
        });
    });

    describe('objdump', () => {
        const zoFile = '/tmp/ce/compiled/example_rkt.zo';

        function runObjdump(compiler: RacketCompiler) {
            return compiler.objdump(zoFile, {dirPath: '/tmp/ce'}, 1024, false, false, false, false, filters);
        }

        it('disassembles BC builds with racket rather than raco decompile', async () => {
            const compiler = makeCompiler('racketbc', '/opt/racket-bc/bin/racket');
            const listing = '; === square ===\n       0: c3   (ret)\n';
            const exec = vi.spyOn(compiler, 'exec').mockResolvedValue(execResult({stdout: listing}));

            const result = await runObjdump(compiler);

            expect(exec).toHaveBeenCalledTimes(1);
            const [exe, args, options] = exec.mock.calls[0];
            expect(exe).toEqual('/opt/racket-bc/bin/racket');
            expect(args).toEqual(['-e', RacketCompiler.bcDisassembleScript('/tmp/ce/example.rkt')]);
            expect(options).toMatchObject({customCwd: '/tmp/ce', maxOutput: 1024});
            expect(result.asm).toEqual(listing);
            expect(result.objdumpTime).toEqual(7);
        });

        it('applies a timeout when disassembling, as that runs the user program', async () => {
            const compiler = makeCompiler('racketbc', '/opt/racket-bc/bin/racket');
            const exec = vi.spyOn(compiler, 'exec').mockResolvedValue(execResult({}));

            await runObjdump(compiler);

            expect(exec.mock.calls[0][2].timeoutMs).toBeGreaterThan(0);
        });

        it('falls back to bytecode when BC disassembly is not available', async () => {
            const compiler = makeCompiler('racketbc', '/opt/racket-bc/bin/racket');
            const exec = vi
                .spyOn(compiler, 'exec')
                .mockResolvedValueOnce(
                    execResult({code: 1, stdout: 'partial', stderr: 'collection not found\n  in: x\n'}),
                )
                .mockResolvedValueOnce(execResult({stdout: '(module example ....)'}));

            const result = await runObjdump(compiler);

            expect(exec.mock.calls[1][0]).toEqual('/opt/racket-bc/bin/raco');
            expect(exec.mock.calls[1][1]).toEqual(['decompile', zoFile]);
            expect(result.asm).toEqual(
                '; Machine code is not available, showing bytecode instead:\n' +
                    '; collection not found\n;   in: x\n\n(module example ....)',
            );
            expect(result.objdumpTime).toEqual(14);
        });

        it('reports both errors when the BC fallback fails too', async () => {
            const compiler = makeCompiler('racketbc', '/opt/racket-bc/bin/racket');
            vi.spyOn(compiler, 'exec')
                .mockResolvedValueOnce(execResult({code: 1, stderr: 'no disassemble'}))
                .mockResolvedValueOnce(execResult({code: 2, stderr: 'no decompile'}));

            const result = await runObjdump(compiler);

            expect(result.asm).toContain('; no disassemble\n');
            expect(result.asm).toContain('<No output: `raco decompile` returned 2>\nno decompile');
        });

        it('keeps the raco decompile error rather than overwriting it with stdout', async () => {
            const compiler = makeCompiler('racketcs', '/opt/racket-cs/bin/racket');
            const exec = vi
                .spyOn(compiler, 'exec')
                .mockResolvedValue(execResult({code: 1, stdout: 'partial', stderr: 'decompile: failed'}));

            const result = await runObjdump(compiler);

            expect(exec).toHaveBeenCalledTimes(1);
            expect(exec.mock.calls[0][0]).toEqual('/opt/racket-cs/bin/raco');
            expect(exec.mock.calls[0][1]).toEqual(['decompile', zoFile]);
            expect(result.asm).toEqual('<No output: `raco decompile` returned 1>\ndecompile: failed');
        });
    });
});
