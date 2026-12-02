import { describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import { Array, Effect, Layer, Option } from 'effect'
import { DocumentSource, LoomCompiler } from '../src/LoomCompiler'
import { refusedBy } from '#ast/LoomFailure'
import { LanguagePackages } from '../src/LanguagePackages'
import { WorkspaceSettings } from '../src/WorkspaceSettings'
import { LoomDiskCache } from '../src/LoomDiskCache'
import { FileSystemSource } from '../src/FileSystemSource'
import { defaultAnchorDelims } from '@athrio/loom-ast/LoomTokens'

const it = effectify(it_)

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const anchor = (name: string): string => `::${'['}${name}]`

const greeting = lines(
  '# Saying hello',
  '',
  'A greeting takes a name and returns a line of welcome.',
  '',
  '=>',
  'const greet = (name: string): string => `Hello, ${name}!`',
)

const helloAnchoring = (line: string) =>
  lines(
    '# The program [hello.ts]',
    '',
    'The program greets the world.',
    '',
    '=>',
    line,
    "console.log(greet('world'))",
  )

const program = `const greet = (name: string): string => \`Hello, \${name}!\`
console.log(greet('world'))
`

const layerOf = (files: Record<string, string>) =>
  Layer.provide(
    LoomCompiler.layer,
    Layer.mergeAll(
      FileSystemSource,
      LoomDiskCache.none,
      Layer.succeed(DocumentSource, {
        read: (path: string) => Effect.succeed(files[path] ?? ''),
        list: Option.some(() => Effect.succeed(Object.keys(files))),
        hold: () => Effect.void,
        forget: () => Effect.void,
      }),
      Layer.succeed(WorkspaceSettings, {
        manifest: () => Effect.succeed(Option.none()),
        resolve: () =>
          Effect.succeed({
            delims: defaultAnchorDelims,
            primaryLanguage: 'typescript',
            variables: {},
            width: 100,
          }),
      }),
    ),
  )

const tangled = (files: Record<string, string>, entry: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.tangle(entry)),
    Effect.provide(layerOf(files)),
  )

const refusal = (files: Record<string, string>, entry: string) =>
  tangled(files, entry).pipe(
    Effect.flip,
    Effect.map((error) => refusedBy(error).join('\n')),
  )

describe('a code anchor composes a section from another loom', () => {
  it.effect('tangles the section its name finds in another loom', () =>
    Effect.gen(function* () {
      const files = yield* tangled(
        {
          '/corpus/greeting.loom': greeting,
          '/corpus/hello.loom': helloAnchoring(anchor('Saying hello')),
        },
        '/corpus/hello.loom',
      )
      expect(files.map((f) => f.path)).toEqual(['/corpus/hello.ts'])
      expect(files[0]!.content).toBe(program)
    }),
  )

  it.effect('refuses a composing anchor that writes a loom’s path', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/greeting.loom': greeting,
        '/corpus/hello.loom': helloAnchoring(`${anchor('Saying hello')}(greeting.loom)`),
      }
      expect(yield* refusal(files, '/corpus/hello.loom')).toContain(
        '/corpus/hello.loom:6: Only an anchor of the `Module` kind names a file, and this anchor composes code. Remove `(greeting.loom)`.',
      )
      const [diagnostic] = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf(files)),
      )
      const at = diagnostic!.position
      expect(files['/corpus/hello.loom'].slice(at.start.offset, at.end.offset)).toBe(
        '(greeting.loom)',
      )
      expect(diagnostic!.fixes).toEqual([{ title: 'Remove `(greeting.loom)`', text: '', at }])
    }),
  )

  it.effect('refuses a name the book does not hold', () =>
    Effect.gen(function* () {
      const message = yield* refusal(
        {
          '/corpus/greeting.loom': greeting,
          '/corpus/hello.loom': helloAnchoring(anchor('Saying goodbye')),
        },
        '/corpus/hello.loom',
      )
      expect(message).toContain(
        '/corpus/hello.loom:6: No section or chapter is called `Saying goodbye`. Write one, or label this anchor `{To be settled}`.',
      )
    }),
  )

  it.effect('refuses a section in another language', () =>
    Effect.gen(function* () {
      const message = yield* refusal(
        {
          '/corpus/settings.loom': `# Saying hello {json}\n\n=>\n{ "greeting": "Hello" }\n`,
          '/corpus/hello.loom': helloAnchoring(anchor('Saying hello')),
        },
        '/corpus/hello.loom',
      )
      expect(message).toContain('`Saying hello` holds json code')
    }),
  )

  it.effect('diagnose marks the broken anchor in the editor', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/greeting.loom': greeting,
        '/corpus/hello.loom': helloAnchoring(anchor('Saying goodbye')),
      }
      const diagnostics = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf(files)),
      )
      const hello = files['/corpus/hello.loom']
      expect(
        diagnostics.map((d) => [
          d.severity,
          hello.slice(d.position.start.offset, d.position.end.offset),
        ]),
      ).toEqual([['error', 'Saying goodbye']])
    }),
  )

  it.effect('the editor inlines the section but maps only the anchoring loom', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/greeting.loom': greeting,
        '/corpus/hello.loom': helloAnchoring(anchor('Saying hello')),
      }
      const hello = files['/corpus/hello.loom']
      const root = yield* LoomCompiler.pipe(
        Effect.flatMap((c) =>
          c.compile(
            {
              read: (path) => Effect.succeed(files[path as keyof typeof files] ?? ''),
              list: Option.some(() => Effect.succeed(Object.keys(files))),
            },
            '/corpus/hello.loom',
          ),
        ),
        Effect.provide(layerOf(files)),
      )
      const product = Option.getOrThrow(
        Array.findFirst(root.embeddedCodes ?? [], (code) => code.id === 'theprogram'),
      )
      const generated = product.snapshot.getText(0, product.snapshot.getLength())
      expect(generated).toBe(program)
      expect(product.mappings.length).toBeGreaterThan(0)
      product.mappings.forEach((m) => {
        const source = m.sourceOffsets[0]!
        const gen = m.generatedOffsets[0]!
        expect(hello.slice(source, source + m.lengths[0]!)).toBe(
          generated.slice(gen, gen + (m.generatedLengths?.[0] ?? m.lengths[0]!)),
        )
        expect(gen).toBeGreaterThanOrEqual(generated.indexOf('\n'))
      })
    }),
  )
})

const chapter = (identity: ReadonlyArray<string>, ...body: ReadonlyArray<string>): string =>
  lines('---', ...identity, '---', '', ...body)

const greetCode = 'const greet = (name: string): string => `Hello, ${name}!`'

const book = (line: string): Record<string, string> => ({
  '/corpus/greetings.loom': chapter(
    ['Part I: Saying things', 'Chapter 1: Greetings'],
    '# Greetings',
    '',
    'A greeting takes a name and returns a line of welcome.',
    '',
    '=>',
    greetCode,
  ),
  '/corpus/words.loom': chapter(
    ['Part I, Chapter 2: Words'],
    '# Words',
    '',
    'This chapter gathers what the program says.',
    '',
    '## Saying hello',
    '',
    'A greeting takes a name and returns a line of welcome.',
    '',
    '=>',
    greetCode,
  ),
  '/corpus/silence.loom': chapter(['Part I, Chapter 3: Silence'], 'Nothing is said here.'),
  '/corpus/setup-one.loom': chapter(['Part I, Chapter 4: Setup'], '# Setup', '', '=>', greetCode),
  '/corpus/setup-two.loom': chapter(
    ['Part II: Doing things', 'Chapter 1: Setup'],
    '# Setup',
    '',
    '=>',
    greetCode,
  ),
  '/corpus/hello-world.loom': chapter(
    ['Part I, Chapter 5: Hello, world'],
    '# Hello, world',
    '',
    '=>',
    greetCode,
  ),
  '/corpus/hello.loom': helloAnchoring(line),
})

describe('a name resolves through the book', () => {
  it.effect('composes the opening section of the chapter a bare name finds', () =>
    Effect.gen(function* () {
      const files = yield* tangled(book(anchor('Greetings')), '/corpus/hello.loom')
      expect(files[0]!.content).toBe(program)
    }),
  )

  it.effect('a path names a section of another chapter, directly or through its part', () =>
    Effect.gen(function* () {
      const direct = yield* tangled(book(anchor('Words, Saying hello')), '/corpus/hello.loom')
      expect(direct[0]!.content).toBe(program)
      const throughPart = yield* tangled(
        book(anchor('Saying things, Words, Saying hello')),
        '/corpus/hello.loom',
      )
      expect(throughPart[0]!.content).toBe(program)
    }),
  )

  it.effect('refuses a bare name that only a section of another chapter carries', () =>
    Effect.gen(function* () {
      const message = yield* refusal(book(anchor('Saying hello')), '/corpus/hello.loom')
      expect(message).toContain(
        '/corpus/hello.loom:6: No section or chapter is called `Saying hello`. Write one, or label this anchor `{To be settled}`.',
      )
    }),
  )

  it.effect('warns when the chapter opens with a section that holds no code', () =>
    Effect.gen(function* () {
      const files = book(anchor('Words'))
      const diagnostics = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf(files)),
      )
      const hello = files['/corpus/hello.loom']!
      expect(
        diagnostics.map((d) => [
          d.severity,
          hello.slice(d.position.start.offset, d.position.end.offset),
        ]),
      ).toEqual([['warning', 'Words']])
      expect(yield* refusal(files, '/corpus/hello.loom')).toContain(
        '/corpus/hello.loom:6: `Words` holds no code yet, so this anchor composes nothing.',
      )
    }),
  )

  it.effect('refuses a chapter that holds no section', () =>
    Effect.gen(function* () {
      const message = yield* refusal(book(anchor('Silence')), '/corpus/hello.loom')
      expect(message).toContain(
        '/corpus/hello.loom:6: No section or chapter is called `Silence`. Write one, or label this anchor `{To be settled}`.',
      )
    }),
  )

  it.effect('a title two chapters share is ambiguous until a part names one', () =>
    Effect.gen(function* () {
      const message = yield* refusal(book(anchor('Setup')), '/corpus/hello.loom')
      expect(message).toContain('`Setup` names 2 sections. Write the path to the one you mean:')
      expect(message).toContain('`Saying things, Setup`')
      expect(message).toContain('`Doing things, Setup`')
      const files = yield* tangled(book(anchor('Doing things, Setup')), '/corpus/hello.loom')
      expect(files[0]!.content).toBe(program)
    }),
  )

  it.effect('offers the path through each part as a fix', () =>
    Effect.gen(function* () {
      const diagnostics = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf(book(anchor('Setup')))),
      )
      expect(diagnostics.flatMap((d) => (d.fixes ?? []).map((fix) => fix.text)).sort()).toEqual([
        'Doing things, Setup',
        'Saying things, Setup',
      ])
    }),
  )

  it.effect('a title that holds a comma resolves whole', () =>
    Effect.gen(function* () {
      const files = yield* tangled(book(anchor('Hello, world')), '/corpus/hello.loom')
      expect(files[0]!.content).toBe(program)
    }),
  )
})

const samePage = chapter(
  ['Part I: Repro', 'Chapter 1: The page'],
  '# The page',
  '',
  "A chapter whose one section carries the chapter's own title.",
  '',
  '## The page [same.html]',
  '',
  '=>',
  '<p>hello from the section</p>',
)

describe('a name repeated among siblings', () => {
  it.effect('refuses a section titled like the chapter heading above it', () =>
    Effect.gen(function* () {
      const message = yield* refusal({ '/corpus/same.loom': samePage }, '/corpus/same.loom')
      expect(message).toContain(
        '/corpus/same.loom:10: Another section of this loom, on line 6, is called `The page` too. Rename one of them.',
      )
    }),
  )

  it.effect('composes a sink from its own code, never from a namesake', () =>
    Effect.gen(function* () {
      const files = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.composition('/corpus/same.loom')),
        Effect.provide(layerOf({ '/corpus/same.loom': samePage })),
      )
      const page = files.find((file) => file.path.endsWith('same.html'))
      expect(page?.content).toContain('<p>hello from the section</p>')
    }),
  )

  it.effect('faults two titles that fold to one name', () =>
    Effect.gen(function* () {
      const loom = lines(
        '# Saying hello',
        '',
        '=>',
        'const hello = 1',
        '',
        '# Saying Hello!',
        '',
        '=>',
        'const again = 2',
      )
      const diagnostics = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/twice.loom')),
        Effect.provide(layerOf({ '/corpus/twice.loom': loom })),
      )
      expect(
        diagnostics.map((d) => [
          d.message,
          loom.slice(d.position.start.offset, d.position.end.offset),
        ]),
      ).toEqual([
        [
          'Another section of this loom, on line 1, is called `Saying Hello!` too. Rename one of them.',
          'Saying Hello!',
        ],
      ])
    }),
  )

  it.effect('faults two chapters of one part that share a title', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/setup-one.loom': chapter(
          ['Part I, Chapter 4: Setup'],
          '# Setup',
          '',
          '=>',
          greetCode,
        ),
        '/corpus/setup-three.loom': chapter(
          ['Part I, Chapter 6: Setup'],
          '# Setup',
          '',
          '=>',
          greetCode,
        ),
      }
      const diagnostics = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/setup-one.loom')),
        Effect.provide(layerOf(files)),
      )
      expect(diagnostics.map((d) => d.message)).toEqual([
        'Another chapter of this part, in setup-three.loom, is called `Setup` too. Rename one of them.',
      ])
    }),
  )
})

describe('a path names parts and chapters by number', () => {
  it.effect('composes through a part and a chapter given by number', () =>
    Effect.gen(function* () {
      const numbered = yield* tangled(
        book(anchor('Part I, Chapter 2, Saying hello')),
        '/corpus/hello.loom',
      )
      expect(numbered[0]!.content).toBe(program)
      const mixed = yield* tangled(book(anchor('Saying things, Chapter 1')), '/corpus/hello.loom')
      expect(mixed[0]!.content).toBe(program)
    }),
  )
})

describe('a fix declares a missing section', () => {
  const diagnose = (text: string) =>
    LoomCompiler.pipe(
      Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
      Effect.provide(layerOf({ '/corpus/hello.loom': text })),
    )
  const applied = (text: string, fix: { readonly text: string; readonly at?: unknown }) => {
    const at = fix.at as { readonly start: { readonly offset: number } }
    return `${text.slice(0, at.start.offset)}${fix.text}${text.slice(at.start.offset)}`
  }

  it.effect('declares the section below the one that names it', () =>
    Effect.gen(function* () {
      const alone = helloAnchoring(anchor('Saying goodbye'))
      const followed = `${alone}\n## Later\n\nMore to come.\n`
      const unsettled = (diagnostics: ReadonlyArray<{ readonly message: string }>) =>
        diagnostics.map((d) => d.message)
      const declared = '`Saying goodbye` holds no code yet, so this anchor composes nothing.'
      const [atEnd, labelled] = (yield* diagnose(alone))[0]!.fixes ?? []
      expect([atEnd!.title, atEnd!.text]).toEqual([
        'Declare the section `Saying goodbye`',
        '\n# Saying goodbye\n',
      ])
      expect(unsettled(yield* diagnose(applied(alone, atEnd!)))).toEqual([declared])
      expect([labelled!.title, labelled!.text]).toEqual([
        'Mark `Saying goodbye` to be settled',
        '{To be settled}',
      ])
      expect(unsettled(yield* diagnose(applied(alone, labelled!)))).toEqual([
        'No section is called `Saying goodbye` yet, so this anchor composes nothing.',
      ])
      const [beforeNext] = (yield* diagnose(followed))[0]!.fixes ?? []
      expect(beforeNext!.text).toBe('# Saying goodbye\n\n')
      expect(applied(followed, beforeNext!)).toContain('# Saying goodbye\n\n## Later')
      expect(unsettled(yield* diagnose(applied(followed, beforeNext!)))).toEqual([declared])
    }),
  )
})

const settleDiagnose = (files: Record<string, string>, entry: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.diagnose(entry)),
    Effect.provide(layerOf(files)),
    Effect.map((diagnostics) => diagnostics.map((d) => [d.severity, d.message])),
  )

const declaredLater = `${helloAnchoring(anchor('Greeting'))}\n# Greeting\n\nA greeting, still to be written.\n`

describe('a section to be settled', () => {
  it.effect('marks an anchor that composes a section with no code, and refuses the tangle', () =>
    Effect.gen(function* () {
      const note = '`Greeting` holds no code yet, so this anchor composes nothing.'
      expect(
        yield* settleDiagnose({ '/corpus/hello.loom': declaredLater }, '/corpus/hello.loom'),
      ).toEqual([['info', note]])
      expect(
        yield* refusal({ '/corpus/hello.loom': declaredLater }, '/corpus/hello.loom'),
      ).toContain(`/corpus/hello.loom:6: ${note}`)
    }),
  )

  it.effect('takes a labelled name nothing carries as meant, and refuses the tangle', () =>
    Effect.gen(function* () {
      const labelled = {
        '/corpus/hello.loom': helloAnchoring(`${anchor('Greeting')}{To be settled}`),
      }
      const note = 'No section is called `Greeting` yet, so this anchor composes nothing.'
      expect(yield* settleDiagnose(labelled, '/corpus/hello.loom')).toEqual([['info', note]])
      expect(yield* refusal(labelled, '/corpus/hello.loom')).toContain(
        `/corpus/hello.loom:6: ${note}`,
      )
    }),
  )

  it.effect('takes the names an anchor says its section provides as a promise', () =>
    Effect.gen(function* () {
      const promised = {
        '/corpus/hello.loom': helloAnchoring(`${anchor('Greeting')}{provides=greet}`),
      }
      const note = 'No section is called `Greeting` yet, so this anchor composes nothing.'
      expect(yield* settleDiagnose(promised, '/corpus/hello.loom')).toEqual([['info', note]])
      expect(yield* refusal(promised, '/corpus/hello.loom')).toContain(
        `/corpus/hello.loom:6: ${note}`,
      )
    }),
  )

  it.effect('notes a label its section has outgrown, and its fix removes it', () =>
    Effect.gen(function* () {
      const settled = `${helloAnchoring(`${anchor('Saying hello')}{To be settled}`)}\n${greeting}`
      const [note] = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf({ '/corpus/hello.loom': settled })),
      )
      expect([note!.severity, note!.message]).toEqual([
        'info',
        '`Saying hello` holds code now. Remove the `{To be settled}` label.',
      ])
      const [fix] = note!.fixes ?? []
      const at = fix!.at!
      const removed = `${settled.slice(0, at.start.offset)}${fix!.text}${settled.slice(at.end.offset)}`
      expect(removed).toContain(`${anchor('Saying hello')}\n`)
      expect(
        yield* settleDiagnose({ '/corpus/hello.loom': removed }, '/corpus/hello.loom'),
      ).toEqual([])
    }),
  )

  it.effect('reads the kind in full beside other parameters', () =>
    Effect.gen(function* () {
      const full = `${anchor('Saying hello')}{kind="To be settled" provides=greet}`
      const labelled = { '/corpus/hello.loom': helloAnchoring(full) }
      expect(yield* settleDiagnose(labelled, '/corpus/hello.loom')).toEqual([
        ['info', 'No section is called `Saying hello` yet, so this anchor composes nothing.'],
      ])
      const settled = `${helloAnchoring(full)}\n${greeting}`
      const [note] = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/hello.loom')),
        Effect.provide(layerOf({ '/corpus/hello.loom': settled })),
      )
      const [fix] = note!.fixes ?? []
      const at = fix!.at!
      const removed = `${settled.slice(0, at.start.offset)}${fix!.text}${settled.slice(at.end.offset)}`
      expect(removed).toContain(`${anchor('Saying hello')}{provides=greet}\n`)
    }),
  )
})

const complete = (text: string, offset: number) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.completions('/corpus/hello.loom', offset)),
    Effect.provide(layerOf({ '/corpus/hello.loom': text })),
  )

const at = (from: number, to: number) => ({
  start: { line: 5, character: from },
  end: { line: 5, character: to },
})

describe("completing what an anchor's braces hold", () => {
  it.effect('offers the kinds and the keys between the braces, and closes braces left open', () =>
    Effect.gen(function* () {
      const closed = helloAnchoring(`${anchor('Greeting')}{To b}`)
      expect(yield* complete(closed, closed.indexOf('To b') + 4)).toEqual([
        { label: 'To be settled', range: at(13, 17), text: 'To be settled' },
        { label: 'Module', range: at(13, 17), text: 'Module' },
        { label: 'kind', range: at(13, 17), text: 'kind=' },
        { label: 'provides', range: at(13, 17), text: 'provides=' },
      ])
      const open = helloAnchoring(`${anchor('Greeting')}{`)
      expect(yield* complete(open, open.indexOf('{') + 1)).toEqual([
        { label: 'To be settled', range: at(13, 13), text: 'To be settled}' },
        { label: 'Module', range: at(13, 13), text: 'Module}' },
        { label: 'kind', range: at(13, 13), text: 'kind=' },
        { label: 'provides', range: at(13, 13), text: 'provides=' },
      ])
      expect(yield* complete(closed, closed.indexOf('Greeting') + 2)).toEqual([])
    }),
  )

  it.effect('offers only the keys the braces do not hold yet', () =>
    Effect.gen(function* () {
      const held = helloAnchoring(`${anchor('Greeting')}{provides=greet }`)
      expect(yield* complete(held, held.indexOf('greet ') + 6)).toEqual([
        { label: 'kind', range: at(28, 28), text: 'kind=' },
      ])
    }),
  )

  it.effect('offers the kinds under the kind key, in quotes where a value needs them', () =>
    Effect.gen(function* () {
      const bare = helloAnchoring(`${anchor('Greeting')}{kind=}`)
      expect(yield* complete(bare, bare.indexOf('kind=') + 5)).toEqual([
        { label: 'To be settled', range: at(18, 18), text: '"To be settled"' },
        { label: 'Module', range: at(18, 18), text: 'Module' },
      ])
      const quoted = helloAnchoring(`${anchor('Greeting')}{kind="To"}`)
      expect(yield* complete(quoted, quoted.indexOf('"To') + 3)).toEqual([
        { label: 'To be settled', range: at(19, 21), text: 'To be settled' },
        { label: 'Module', range: at(19, 21), text: 'Module' },
      ])
    }),
  )
})

describe('brackets after an anchor', () => {
  it.effect('stay code, so an index survives the tangle', () =>
    Effect.gen(function* () {
      const indexed = {
        '/corpus/hello.loom': `${helloAnchoring(`${anchor('Saying hello')}[0]`)}\n${greeting}`,
      }
      expect(yield* settleDiagnose(indexed, '/corpus/hello.loom')).toEqual([])
      const [file] = yield* tangled(indexed, '/corpus/hello.loom')
      expect(file!.content).toContain('`Hello, ${name}!`[0]\n')
    }),
  )
})

const contractsOf = (text: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.contracts('/corpus/hello.loom')),
    Effect.provide(layerOf({ '/corpus/hello.loom': text })),
  )

describe('what an anchor says its section provides', () => {
  it.effect('names what the section must declare, and nothing to be settled', () =>
    Effect.gen(function* () {
      const stated = `${helloAnchoring(`${anchor('Saying hello')}{provides=[greet, farewell]}`)}\n${greeting}`
      const [contract] = yield* contractsOf(stated)
      expect(contract!.target.path).toBe('/corpus/hello.loom')
      expect(contract!.target.range.start).toEqual({ line: 13, character: 0 })
      expect(contract!.language).toBe('typescript')
      expect(contract!.expected.map((expected) => expected.name)).toEqual(['greet', 'farewell'])
      expect(contract!.expected[1]!.diagnostic.message).toBe(
        '`Saying hello` declares no `farewell`, though this anchor lists it in `provides`. Declare it in `Saying hello`, or take it out of `provides`.',
      )
      const waiting = helloAnchoring(
        `${anchor('Saying hello')}{kind="To be settled" provides=greet}`,
      )
      expect(yield* contractsOf(waiting)).toEqual([])
    }),
  )
})

const promisedOf = (text: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.promised('/corpus/hello.loom', 'theprogram')),
    Effect.provide(layerOf({ '/corpus/hello.loom': text })),
  )

describe('what a program is promised', () => {
  it.effect('names what an unsettled section is promised, and nothing once it is written', () =>
    Effect.gen(function* () {
      expect(yield* promisedOf(helloAnchoring(`${anchor('Greeting')}{provides=greet}`))).toEqual([
        { name: 'greet', section: 'Greeting' },
      ])
      const settled = `${helloAnchoring(`${anchor('Saying hello')}{provides=greet}`)}\n${greeting}`
      expect(yield* promisedOf(settled)).toEqual([])
    }),
  )
})

const cycles = (files: Record<string, string>, entry: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.diagnose(entry)),
    Effect.provide(layerOf(files)),
    Effect.map((found) =>
      found
        .filter((d) => d.message.startsWith('Circular composition'))
        .map((d) => ({ line: d.position.start.line, message: d.message })),
    ),
  )

const looping = lines(
  '# Main [main.ts]',
  '',
  '=>',
  anchor('A'),
  '',
  '## A',
  '',
  '=>',
  'const a = 1',
  anchor('B'),
  '',
  '## B',
  '',
  '=>',
  'const b = 2',
  anchor('A'),
)

describe('a section composed into itself', () => {
  it.effect('faults each anchor of two sections that compose each other', () =>
    Effect.gen(function* () {
      const files = { '/corpus/main.loom': looping }
      expect(yield* cycles(files, '/corpus/main.loom')).toEqual([
        {
          line: 10,
          message:
            'Circular composition: `A` → `B` → `A`. Remove this anchor, or the one in `B`.',
        },
        {
          line: 16,
          message:
            'Circular composition: `B` → `A` → `B`. Remove this anchor, or the one in `A`.',
        },
      ])
      expect(yield* refusal(files, '/corpus/main.loom')).toContain(
        '/corpus/main.loom:16: Circular composition',
      )
    }),
  )

  it.effect('faults a section that composes itself', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines(
          '# Main [main.ts]',
          '',
          '=>',
          anchor('A'),
          '',
          '## A',
          '',
          '=>',
          anchor('A'),
        ),
      }
      expect(yield* cycles(files, '/corpus/main.loom')).toEqual([
        {
          line: 9,
          message: 'Circular composition: `A` composes itself. Remove this anchor.',
        },
      ])
    }),
  )

  it.effect('faults a loop that runs through two looms', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/ping.loom': lines('# Pinging [ping.ts]', '', '=>', anchor('Ponging')),
        '/corpus/pong.loom': lines('# Ponging', '', '=>', anchor('Pinging')),
      }
      expect((yield* cycles(files, '/corpus/ping.loom')).map((fault) => fault.message)).toEqual([
        'Circular composition: `Pinging` → `Ponging` → `Pinging`. Remove this anchor, or the one in `Ponging`.',
      ])
    }),
  )

  it.effect('leaves a section composed in two places alone', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines(
          '# Main [main.ts]',
          '',
          '=>',
          anchor('A'),
          anchor('B'),
          '',
          '## A',
          '',
          '=>',
          anchor('C'),
          'const a = 1',
          '',
          '## B',
          '',
          '=>',
          anchor('C'),
          'const b = 2',
          '',
          '## C',
          '',
          '=>',
          'const c = 0',
        ),
      }
      expect(yield* cycles(files, '/corpus/main.loom')).toEqual([])
      const [file] = yield* tangled(files, '/corpus/main.loom')
      expect(file?.content.split('const c = 0').length).toBe(3)
    }),
  )

  it.effect('leaves two sections that refer to each other alone', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines(
          '# Main [main.ts]',
          '',
          '=>',
          `${anchor('Helper')}{Module}`,
          'const main = 1',
          '',
          '## Helper [helper.ts]',
          '',
          '=>',
          `${anchor('Main')}{Module}`,
          'const helper = 1',
        ),
      }
      expect(yield* cycles(files, '/corpus/main.loom')).toEqual([])
    }),
  )
})

const unused = (files: Record<string, string>, entry: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.diagnose(entry)),
    Effect.provide(layerOf(files)),
    Effect.map((found) =>
      found
        .filter((d) => d.message.includes('is never used'))
        .map((d) => ({ line: d.position.start.line, message: d.message })),
    ),
  )

const withHelper = (main: ReadonlyArray<string>) =>
  lines(...main, '', '## Helper', '', '=>', 'const help = 1')

describe('code that no file includes', () => {
  it.effect('warns of a section whose code no file includes', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': withHelper(['# Main [main.ts]', '', '=>', 'const main = 1']),
      }
      expect(yield* unused(files, '/corpus/main.loom')).toEqual([
        { line: 6, message: '`Helper` is never used across the corpus.' },
      ])
    }),
  )

  it.effect('counts a section an anchor composes as used', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': withHelper(['# Main [main.ts]', '', '=>', anchor('Helper')]),
      }
      expect(yield* unused(files, '/corpus/main.loom')).toEqual([])
    }),
  )

  it.effect('judges nothing in a corpus that writes no file', () =>
    Effect.gen(function* () {
      const files = { '/corpus/main.loom': withHelper(['# Main', '', '=>', 'const main = 1']) }
      expect(yield* unused(files, '/corpus/main.loom')).toEqual([])
    }),
  )

  it.effect('passes over an unfinished chapter', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines('# Main [main.ts]', '', '=>', 'const main = 1'),
        '/corpus/sketch.loom': withHelper(['---', 'Status: Planned', '---', '', '# Sketch']),
      }
      expect(yield* unused(files, '/corpus/sketch.loom')).toEqual([])
    }),
  )

  it.effect('passes over a chapter written in prose', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines('# Main [main.ts]', '', '=>', 'const main = 1'),
        '/corpus/genesis.loom': withHelper(['---', 'Language: Prose', '---', '', '# Genesis']),
      }
      expect(yield* unused(files, '/corpus/genesis.loom')).toEqual([])
    }),
  )
})

const inProse = (files: Record<string, string>, entry: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.diagnose(entry)),
    Effect.provide(layerOf(files)),
    Effect.map((found) =>
      found
        .filter((d) => d.message.startsWith('Prose holds no code'))
        .map((d) => ({ line: d.position.start.line, message: d.message })),
    ),
  )

const proseFault =
  'Prose holds no code. Quote this code in a fence, or name its language on the heading, as in `{TypeScript}`.'

describe('code in prose', () => {
  it.effect('faults an arrow in a chapter written in prose', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/notes.loom': lines(
          '---',
          'Language: Prose',
          '---',
          '',
          '# Notes',
          '',
          '=>',
          'const x = 1',
        ),
      }
      expect(yield* inProse(files, '/corpus/notes.loom')).toEqual([
        { line: 7, message: proseFault },
      ])
    }),
  )

  it.effect('faults an arrow in a {Prose} section of a TypeScript chapter', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/main.loom': lines(
          '# Main [main.ts]',
          '',
          '=>',
          'const main = 1',
          '',
          '## An aside {Prose}',
          '',
          '=>',
          'Words for a reader.',
        ),
      }
      expect(yield* inProse(files, '/corpus/main.loom')).toEqual([{ line: 8, message: proseFault }])
    }),
  )

  it.effect('leaves code alone where the heading names another language', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/notes.loom': lines(
          '---',
          'Language: Prose',
          '---',
          '',
          '# Notes',
          '',
          '## Installing it {Bash}',
          '',
          '=>',
          'bun install',
          '',
          '## The read-me [README.md]',
          '',
          '=>',
          'Programs written to be read.',
        ),
      }
      expect(yield* inProse(files, '/corpus/notes.loom')).toEqual([])
    }),
  )
})

const servingLayer = (
  files: Record<string, string>,
  served: Option.Option<ReadonlyArray<string>>,
) =>
  Layer.provide(
    layerOf(files),
    Layer.succeed(LanguagePackages, {
      hold: () => Effect.void,
      moduleSpecifier: () => Effect.succeed(Option.none()),
      languagesFor: () => Effect.succeed(served),
    }),
  )

const unservedFault = (language: string): string =>
  `No language service of this workspace serves \`${language}\`, so the editor checks none of its code. The code tangles all the same. Turn the language on with \`loom add ${language}\`.`

const unserved = (
  files: Record<string, string>,
  entry: string,
  served: Option.Option<ReadonlyArray<string>> = Option.some(['typescript', 'javascript']),
) =>
  LoomCompiler.pipe(
    Effect.flatMap((c) => c.diagnose(entry)),
    Effect.provide(servingLayer(files, served)),
    Effect.map((found) =>
      found
        .filter((d) => d.message.startsWith('No language service'))
        .map((d) => ({ line: d.position.start.line, severity: d.severity, message: d.message })),
    ),
  )

const recipe = lines(
  '---',
  'Language: Lua',
  '---',
  '',
  '# A recipe [recipe.lua]',
  '',
  '=>',
  'print("stir")',
  '',
  '## Installing it {Bash}',
  '',
  '=>',
  'bun install',
  '',
  '## The same, in full {lang=sh}',
  '',
  '=>',
  'bun install',
)

describe('a language no service serves', () => {
  it.effect('warns of the chapter language and of each language a heading names', () =>
    Effect.gen(function* () {
      expect(yield* unserved({ '/corpus/recipe.loom': recipe }, '/corpus/recipe.loom')).toEqual([
        { line: 2, severity: 'warning', message: unservedFault('lua') },
        { line: 10, severity: 'warning', message: unservedFault('bash') },
        { line: 15, severity: 'warning', message: unservedFault('sh') },
      ])
    }),
  )

  it.effect('tangles the code all the same', () =>
    Effect.gen(function* () {
      const files = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.tangle('/corpus/recipe.loom')),
        Effect.provide(servingLayer({ '/corpus/recipe.loom': recipe }, Option.some([]))),
      )
      expect(files.length).toBe(1)
      expect(files[0]!.content).toContain('print("stir")')
    }),
  )

  it.effect('warns of the language a sink\'s extension belongs to, once for the loom', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/packaging.loom': lines(
          '# The program [main.ts]',
          '',
          '=>',
          'const main = 1',
          '',
          '## The manifest [package.json]',
          '',
          '=>',
          '{ "name": "main" }',
          '',
          '## The compiler\'s settings [tsconfig.json]',
          '',
          '=>',
          '{ "strict": true }',
          '',
          '## The read-me [README.md]',
          '',
          '=>',
          'Programs written to be read.',
        ),
      }
      expect(yield* unserved(files, '/corpus/packaging.loom')).toEqual([
        { line: 6, severity: 'warning', message: unservedFault('json') },
        { line: 16, severity: 'warning', message: unservedFault('markdown') },
      ])
    }),
  )

  it.effect('reads the language of the file a chapter\'s Package names', () =>
    Effect.gen(function* () {
      const chapterInto = (file: string) => ({
        '/corpus/room.loom': lines(
          '---',
          `Package: ${file}`,
          '---',
          '',
          '# A room {Tangle}',
          '',
          '=>',
          'room = {}',
        ),
      })
      expect(yield* unserved(chapterInto('src/room.lua'), '/corpus/room.loom')).toEqual([
        { line: 2, severity: 'warning', message: unservedFault('lua') },
      ])
      expect(yield* unserved(chapterInto('src/room.ts'), '/corpus/room.loom')).toEqual([])
      expect(yield* unserved(chapterInto('src/'), '/corpus/room.loom')).toEqual([])
    }),
  )

  it.effect('reads one language from every ignore file, and none from plain text', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/shipping.loom': lines(
          '# The licence [LICENSE]',
          '',
          '=>',
          'MIT',
          '',
          '## What git ignores [.gitignore]',
          '',
          '=>',
          'node_modules',
          '',
          '## The image [docker/Dockerfile]',
          '',
          '=>',
          'FROM oven/bun',
          '',
          '## The notes [notes.txt]',
          '',
          '=>',
          'Shipped on a Friday.',
          '',
          '## What the image leaves out [.dockerignore]',
          '',
          '=>',
          'node_modules',
        ),
      }
      expect(yield* unserved(files, '/corpus/shipping.loom')).toEqual([
        { line: 6, severity: 'warning', message: unservedFault('ignore') },
        { line: 11, severity: 'warning', message: unservedFault('dockerfile') },
      ])
    }),
  )

  it.effect('reads a heading\'s own language before its sink\'s', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/notes.loom': lines('# Notes {TypeScript} [notes.txt]', '', '=>', 'const notes = 1'),
      }
      expect(yield* unserved(files, '/corpus/notes.loom')).toEqual([])
    }),
  )

  it.effect('keeps quiet about a language a service serves beside its own', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/script.loom': lines(
          '---',
          'Language: JavaScript',
          '---',
          '',
          '# A script [script.mjs]',
          '',
          '=>',
          'const main = 1',
          '',
          '## Typed {TypeScript}',
          '',
          '=>',
          'const typed: number = 1',
        ),
      }
      expect(yield* unserved(files, '/corpus/script.loom')).toEqual([])
    }),
  )

  it.effect('keeps quiet about prose, a kind, and code in no language', () =>
    Effect.gen(function* () {
      const files = {
        '/corpus/notes.loom': lines(
          '---',
          'Language: Prose',
          'Package: notes.ts',
          '---',
          '',
          '# Notes',
          '',
          '## The module {Tangle}',
          '',
          '=>',
          'const notes = 1',
          '',
          '## Plain {plaintext}',
          '',
          '=>',
          'no language at all',
        ),
      }
      expect(yield* unserved(files, '/corpus/notes.loom')).toEqual([])
    }),
  )

  it.effect('judges nothing while the packages of the workspace are not known', () =>
    Effect.gen(function* () {
      const files = { '/corpus/recipe.loom': recipe }
      expect(yield* unserved(files, '/corpus/recipe.loom', Option.none())).toEqual([])
    }),
  )

  it.effect('judges nothing where the environment provides no packages', () =>
    Effect.gen(function* () {
      const found = yield* LoomCompiler.pipe(
        Effect.flatMap((c) => c.diagnose('/corpus/recipe.loom')),
        Effect.provide(layerOf({ '/corpus/recipe.loom': recipe })),
      )
      expect(found.filter((d) => d.message.startsWith('No language service'))).toEqual([])
    }),
  )
})
