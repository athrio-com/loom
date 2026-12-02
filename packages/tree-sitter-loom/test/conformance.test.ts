import { afterAll, beforeAll, describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import { Array, Effect, Option, pipe } from 'effect'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boxOf, type LoomWeft } from '@athrio/loom-ast/Weft'
import { LoomSourceRanges } from '@athrio/loom-lang/ast/LineRanges'
import { WeftClassifier } from '@athrio/loom-lang/ast/WeftClassifier'

const it = effectify(it_)

type LineKind =
  | 'frontmatter'
  | 'heading'
  | 'divider'
  | 'arrow'
  | 'code'
  | 'fence'
  | 'tilde'
  | 'box'
  | 'text'
  | 'none'

const kindOfWeft: Record<LoomWeft['type'], LineKind> = {
  FrontmatterWeft: 'frontmatter',
  HeadingWeft: 'heading',
  ArrowWeft: 'arrow',
  CodeWeft: 'code',
  FenceWeft: 'fence',
  TildeWeft: 'tilde',
  PreambleWeft: 'text',
  ProseWeft: 'text',
  DividerWeft: 'divider',
}

const kindOf = (weft: LoomWeft): LineKind =>
  pipe(
    boxOf(weft),
    Option.filter((box) => box.side !== 'stray'),
    Option.match({
      onNone: () => kindOfWeft[weft.type],
      onSome: (): LineKind => 'box',
    }),
  )

const classifierKinds = (text: string): Effect.Effect<ReadonlyArray<LineKind>> =>
  Effect.gen(function* () {
    const sources = yield* LoomSourceRanges
    const classifier = yield* WeftClassifier
    const ranges = yield* sources.rangesOf(text)
    return classifier.classifyWefts(text)(ranges).map(kindOf)
  }).pipe(
    Effect.provide(LoomSourceRanges.layer),
    Effect.provide(WeftClassifier.layer),
    Effect.orDie,
  )

const lineBreak = /\r\n|\r|\n/

const lineCount = (text: string): number =>
  text.length === 0 ? 0 : text.split(lineBreak).length - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0)

const grammarDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const treeSitterBinary = join(
  dirname(createRequire(import.meta.url).resolve('tree-sitter-cli/package.json')),
  process.platform === 'win32' ? 'tree-sitter.exe' : 'tree-sitter',
)

const treeSitter = (args: ReadonlyArray<string>): Effect.Effect<string> =>
  Effect.sync(
    () =>
      spawnSync(treeSitterBinary, args, {
        cwd: grammarDir,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
      }).stdout,
  )

const scratch = mkdtempSync(join(tmpdir(), 'tree-sitter-loom-'))
const library = join(scratch, 'loom.so')

const compileTime = 120_000

beforeAll(() => Effect.runPromise(treeSitter(['build', '--output', library])), { timeout: compileTime })

const parseTree = (file: string): Effect.Effect<string> =>
  treeSitter(['parse', '--lib-path', library, '--lang-name', 'loom', file])

type Block = 'frontmatter' | 'heading' | 'divider' | 'preamble' | 'code' | 'prose'

const blockKind: Record<Block, LineKind> = {
  frontmatter: 'frontmatter',
  heading: 'heading',
  divider: 'divider',
  preamble: 'text',
  code: 'code',
  prose: 'text',
}

const blockPattern =
  /\((frontmatter|heading|divider|preamble|code|prose) \[(\d+), \d+\] - \[(\d+), (\d+)\]/g

const rowsOf = (match: RegExpMatchArray): ReadonlyArray<readonly [number, LineKind]> => {
  const [, block, startRow, endRow, endColumn] = match
  const start = Number(startRow)
  const end = Number(endColumn) === 0 ? Number(endRow) - 1 : Number(endRow)
  return Array.range(start, end).map((row) => [row, blockKind[block as Block]] as const)
}

type Mark = 'arrow' | 'tilde' | 'code_fence' | 'box_fence'

const markKind: Record<Mark, LineKind> = {
  arrow: 'arrow',
  tilde: 'tilde',
  code_fence: 'fence',
  box_fence: 'box',
}

const markPattern = /\((arrow|tilde|code_fence|box_fence) \[(\d+), \d+\]/g

const markRows = (tree: string): ReadonlyArray<readonly [number, LineKind]> =>
  Array.fromIterable(tree.matchAll(markPattern)).map(
    ([, mark, row]) => [Number(row), markKind[mark as Mark]] as const,
  )

const grammarKinds = (tree: string, count: number): ReadonlyArray<LineKind> => {
  const rows = new Map([
    ...Array.fromIterable(tree.matchAll(blockPattern)).flatMap(rowsOf),
    ...markRows(tree),
  ])
  return count === 0 ? [] : Array.range(0, count - 1).map((row) => rows.get(row) ?? 'none')
}

type Disagreement = {
  readonly line: number
  readonly classifier: LineKind
  readonly grammar: LineKind
}

const disagreements = (
  classifier: ReadonlyArray<LineKind>,
  grammar: ReadonlyArray<LineKind>,
): ReadonlyArray<Disagreement> =>
  Array.zip(classifier, grammar)
    .map(([c, g], i) => ({ line: i + 1, classifier: c, grammar: g }))
    .filter((d) => d.classifier !== d.grammar)

const checkLoom = (file: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const text = readFileSync(file, 'utf8')
    const tree = yield* parseTree(file)
    expect(tree).not.toMatch(/\((ERROR|MISSING)/)
    const count = lineCount(text)
    const classifier = Array.take(yield* classifierKinds(text), count)
    expect(disagreements(classifier, grammarKinds(tree, count))).toEqual([])
  })

describe('the generated parser', () => {
  it.effect(
    'matches what grammar.js generates',
    () =>
      Effect.gen(function* () {
        yield* treeSitter(['generate', '--output', join(scratch, 'generated')])
        expect(readFileSync(join(scratch, 'generated', 'parser.c'), 'utf8')).toBe(
          readFileSync(join(grammarDir, 'src', 'parser.c'), 'utf8'),
        )
      }),
    60_000,
  )
})

const repository = resolve(grammarDir, '..', '..')

const repositoryLooms: ReadonlyArray<string> = ['corpus', 'docs', 'examples']
  .flatMap((folder) =>
    readdirSync(join(repository, folder), { recursive: true, encoding: 'utf8' }).map((path) =>
      join(folder, path),
    ),
  )
  .filter(
    (path) =>
      path.endsWith('.loom') &&
      path.split(/[\\/]/).every((part) => part !== 'node_modules' && !part.startsWith('.')),
  )

describe('the grammar agrees with the classifier', () => {
  repositoryLooms.forEach((path) =>
    it.effect(path, () => checkLoom(join(repository, path)), 30_000),
  )
})

const anchor = (name: string): string => `::${'['}${name}]`

const fixture = (name: string, rows: ReadonlyArray<string>, ending: string = '\n'): string => {
  const file = join(scratch, `${name}.loom`)
  writeFileSync(file, rows.map((row) => `${row}${ending}`).join(''))
  return file
}

const fencedBlock = [
  '---',
  'Language: Markdown',
  '---',
  '',
  '# A README [README.md]',
  '',
  '=>',
  '````md',
  '# Title',
  '',
  '=> not an arrow here',
  '~ nor a tilde',
  '```sh',
  '## Usage',
  '````',
  '',
  'Back in prose.',
  '',
  '=>',
  '',
  anchor('Usage'),
  '# The next section',
]

const fenceAndBox = [
  '# Quoting a loom',
  '',
  '```loom',
  '# Not a heading',
  '=>',
  '```',
  '~ prose opens here',
  '',
  '::: A remark {Note}',
  '# Also not a heading',
  '=> nor an arrow',
  '```',
  '::: nor a box inside the box',
  ':::',
  '',
  '=>',
  '',
  'code()',
]

const anchorBraces = [
  '# Greeting',
  '',
  `A greeting waits for ${anchor('Greeting function')}{To be settled}.`,
  '',
  '=>',
  '',
  `${anchor('Greeting function')}{kind="To be settled" provides=[greet, farewell]}`,
  `${anchor('Saying hello')}(room.ts){provides=greet}`,
  `const origin = ${anchor('Point')} {X: 1}`,
]

const headingBraces = [
  '# Install {Bash}',
  '',
  '=>',
  '',
  'echo',
  '',
  '# Build {kind=Tangle lang=sh}',
  '',
  '=>',
  '',
  'echo',
  '',
  '# Run {kind=Tangle} [run.sh]',
  '',
  '=>',
  '',
  'echo',
]

const boxLines = [
  '# Boxes',
  '',
  '::: Why a grid {Note}',
  `The room is small, as ${anchor('Room')} says.`,
  ':::',
  '',
  '::: Rooms {kind=Chapter}',
  ':::',
  '',
  '  :::',
  '  A note with no name.',
  '  :::',
  '',
  '::: Why {x} matters',
  ':::',
  '',
  ':::: Four colons open nothing',
  '',
  '::: Never closed',
  '# Still the body',
]

const discussion = [
  '---',
  'Part I, Discussion 1: Waking',
  '---',
  '',
  '# Waking',
  '',
  'Whether a monster wakes on its own.',
  '',
  'A monster that sleeps',
  '---',
  '',
  '~ Yegor',
  'It should wait for the player.',
  '=> and this arrow is only words',
  '~ Claude',
  'Then no timer starts on its own.',
  '',
  '::: {Conclusion}',
  'A monster waits for the player.',
  ':::',
]

describe('the corners', () => {
  it.effect('fenced code holds headings, arrows and shorter fences as code', () =>
    checkLoom(fixture('fenced', fencedBlock)),
  )
  it.effect('Windows line endings read as Unix ones do', () =>
    checkLoom(fixture('crlf', fencedBlock, '\r\n')),
  )
  it.effect('a fence and a box keep their marks inert', () =>
    checkLoom(fixture('fence-and-box', fenceAndBox)),
  )
  it.effect('a box line holds its name and its braces', () =>
    Effect.gen(function* () {
      const file = fixture('box-lines', boxLines)
      yield* checkLoom(file)
      const tree = yield* parseTree(file)
      expect(tree.match(/\(box_name /g)).toHaveLength(4)
      expect(tree.match(/\(box_specifier /g)).toHaveLength(2)
      expect(tree.match(/\(parameter /g)).toHaveLength(1)
      expect(tree.match(/\(anchor /g)).toHaveLength(1)
    }),
  )
  it.effect('braces that touch an anchor hold its label or its parameters', () =>
    Effect.gen(function* () {
      const file = fixture('anchor-braces', anchorBraces)
      yield* checkLoom(file)
      const tree = yield* parseTree(file)
      expect(tree.match(/\(anchor_specifier /g)).toHaveLength(3)
      expect(tree.match(/\(parameter /g)).toHaveLength(3)
    }),
  )
  it.effect("a heading's braces hold a label or parameters", () =>
    Effect.gen(function* () {
      const file = fixture('heading-braces', headingBraces)
      yield* checkLoom(file)
      const tree = yield* parseTree(file)
      expect(tree.match(/\(specifier /g)).toHaveLength(3)
      expect(tree.match(/\(parameter /g)).toHaveLength(3)
      expect(tree.match(/\(label /g)).toHaveLength(1)
    }),
  )
  it.effect('a discussion reads a tilde as a message and an arrow as prose', () =>
    Effect.gen(function* () {
      const file = fixture('discussion', discussion)
      yield* checkLoom(file)
      const tree = yield* parseTree(file)
      expect(tree.match(/\(tilde /g)).toHaveLength(2)
      expect(tree.match(/\(arrow /g)).toBeNull()
    }),
  )
  it.effect('a last line needs no line break', () =>
    Effect.gen(function* () {
      const file = join(scratch, 'unterminated.loom')
      writeFileSync(file, fenceAndBox.join('\n'))
      yield* checkLoom(file)
    }),
  )
})

type Position = readonly [row: number, column: number]
type Span = { readonly start: Position; readonly end: Position }
type Injection = {
  readonly row: number
  readonly language: string
  readonly content: ReadonlyArray<Span>
}

const fixedLanguage = '#set!'

const capturePattern =
  /capture: (?:\d+ - )?([\w.]+), start: \((\d+), (\d+)\), end: \((\d+), (\d+)\)(?:, text: `([^`\n]*)`)?$/gm

const injectionOf = (match: string): ReadonlyArray<Injection> => {
  const captures = Array.fromIterable(match.matchAll(capturePattern))
  const named = Array.findFirst(
    captures,
    ([, name]) => name === 'injection.language' || name === 'injection.filename',
  )
  const content = captures
    .filter(([, name]) => name === 'injection.content')
    .map(([, , startRow, startColumn, endRow, endColumn]) => ({
      start: [Number(startRow), Number(startColumn)] as const,
      end: [Number(endRow), Number(endColumn)] as const,
    }))
  return pipe(
    Array.head(content),
    Option.map((first) => ({
      row: first.start[0],
      language: Option.match(named, {
        onNone: () => fixedLanguage,
        onSome: ([, , , , , , text]) => text ?? '',
      }),
      content,
    })),
    Option.toArray,
  )
}

const injectionsOf = (query: string, file: string): Effect.Effect<ReadonlyArray<Injection>> =>
  Effect.map(
    treeSitter(['query', '--lib-path', library, '--lang-name', 'loom', query, file]),
    (printed) =>
      printed
        .split(/^\s*pattern: \d+$/m)
        .slice(1)
        .flatMap(injectionOf),
  )

const languageForms = [
  '---',
  'Package: src/out.ts',
  'Language: TypeScript',
  '---',
  '',
  '# A specifier {json}',
  '',
  '=>',
  '',
  '{}',
  '',
  '# A sink [run.sh]',
  '',
  '=>',
  '',
  'echo',
  '',
  '# The Package file {Tangle}',
  '',
  `=> ${anchor('A sink')}`,
  '',
  'export {}',
  '',
  '# The chapter',
  '',
  '=>',
  '',
  'const a = 1',
  anchor('A specifier'),
  `${anchor('A sink')}${anchor('A specifier')}`,
  'export { a }',
  '',
  '# A Prose section {Prose}',
  '',
  '=>',
  '',
  'Some text.',
  '',
  '# A lang parameter {kind=Tangle lang=sh}',
  '',
  '=>',
  '',
  'echo',
  '',
  '# A kind in full {kind=Tangle}',
  '',
  '=>',
  '',
  'export {}',
]

const rowsWhere = (test: (line: string) => boolean): ReadonlyArray<number> =>
  Array.range(0, languageForms.length - 1).filter((row) => test(languageForms[row]))

const headingRows = rowsWhere((line) => line.startsWith('# '))

const blockEnd = (arrow: number): number =>
  Option.getOrElse(
    Array.findFirst(headingRows, (row) => row > arrow),
    () => languageForms.length,
  )

const codeLanguages = (query: string): Effect.Effect<ReadonlyArray<ReadonlyArray<string>>> =>
  Effect.map(injectionsOf(query, fixture('language-forms', languageForms)), (injections) =>
    rowsWhere((line) => line.startsWith('=>')).map((arrow) =>
      injections
        .filter((injection) => injection.row >= arrow && injection.row < blockEnd(arrow))
        .map((injection) => injection.language),
    ),
  )

describe('the injections', () => {
  it.effect('the shared queries inject each code block once', () =>
    Effect.map(codeLanguages('queries/injections.scm'), (languages) =>
      expect(languages).toEqual([
        ['json'],
        ['run.sh'],
        ['src/out.ts'],
        ['TypeScript'],
        [fixedLanguage],
        ['sh'],
        ['src/out.ts'],
      ]),
    ),
  )
  it.effect("Helix's queries inject each code block once", () =>
    Effect.map(codeLanguages('editors/helix/queries/loom/injections.scm'), (languages) =>
      expect(languages).toEqual([
        ['json'],
        ['run.sh'],
        ['src/out.ts'],
        [fixedLanguage],
        [fixedLanguage],
        ['sh'],
        ['src/out.ts'],
      ]),
    ),
  )
  it.effect("Zed's queries inject each code block once", () =>
    Effect.map(codeLanguages('editors/zed/languages/loom/injections.scm'), (languages) =>
      expect(languages).toEqual([
        ['json'],
        ['sh'],
        ['TypeScript'],
        ['TypeScript'],
        [fixedLanguage],
        ['sh'],
        ['TypeScript'],
      ]),
    ),
  )
})

const anchorRow = languageForms.indexOf(anchor('A specifier'))

const before = (a: Position, b: Position): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1])

const covers = (span: Span, position: Position): boolean =>
  before(span.start, position) && !before(span.end, position)

describe('the anchors in a code block', () => {
  ;[
    'queries/injections.scm',
    'editors/helix/queries/loom/injections.scm',
    'editors/zed/languages/loom/injections.scm',
  ].forEach((query) =>
    it.effect(`stay out of the text ${query} injects`, () =>
      Effect.map(injectionsOf(query, fixture('language-forms', languageForms)), (injections) =>
        expect(
          injections.some((injection) =>
            injection.content.some((span) => covers(span, [anchorRow, 0])),
          ),
        ).toBe(false),
      ),
    ),
  )
})

const fieldForms = [
  '---',
  'Tasks 1: The next release',
  'Discussion 2: Waking',
  'Trope Chapter: Payments',
  'Part III, Chapter 2: The classifier stage',
  'Book: Loom builds Loom',
  'Package: src/out.ts',
  'Target: src/old.ts',
  'Language: TypeScript',
  'Rooted in: Tasks',
  'Entries: Billing',
  'Status: Planned',
  'Priority: 2',
  '---',
]

const valueOf = (field: string): string => field.slice(field.indexOf(': ') + 2)

const coloursOf = (query: string): Effect.Effect<ReadonlyArray<ReadonlyArray<string>>> =>
  Effect.map(
    treeSitter([
      'query',
      '--lib-path',
      library,
      '--lang-name',
      'loom',
      query,
      fixture('field-forms', fieldForms),
    ]),
    (printed) => {
      const captures = Array.fromIterable(printed.matchAll(capturePattern))
      return fieldForms
        .filter((field) => field.includes(': '))
        .map((field) =>
          captures.filter(([, , , , , , text]) => text === valueOf(field)).map(([, name]) => name),
        )
    },
  )

const coloured = (title: string, path: string): ReadonlyArray<ReadonlyArray<string>> => [
  ...Array.replicate([title], 5),
  ...Array.replicate([path], 2),
  ['type'],
  ...Array.replicate(['string'], 4),
]

describe("the frontmatter's colours", () => {
  it.effect('the shared queries give each value one colour', () =>
    Effect.map(coloursOf('queries/highlights.scm'), (colours) =>
      expect(colours).toEqual(coloured('markup.heading', 'string.special.path')),
    ),
  )
  it.effect("Helix's queries give each value one colour", () =>
    Effect.map(coloursOf('editors/helix/queries/loom/highlights.scm'), (colours) =>
      expect(colours).toEqual(coloured('markup.heading', 'string.special.path')),
    ),
  )
  it.effect("Zed's queries give each value one colour", () =>
    Effect.map(coloursOf('editors/zed/languages/loom/highlights.scm'), (colours) =>
      expect(colours).toEqual(coloured('title', 'link_uri')),
    ),
  )
})

const lastGrammarCommit: Effect.Effect<string> = Effect.sync(() => {
  const asked = spawnSync('git', ['log', '-1', '--format=%H', '--', 'src'], {
    cwd: grammarDir,
    encoding: 'utf8',
  })
  expect(asked.status).toBe(0)
  return asked.stdout.trim()
})

const pinnedRevision = (manifest: string): Option.Option<string> =>
  pipe(
    Option.fromNullishOr(
      /rev = "([0-9a-f]{40})"/.exec(readFileSync(join(grammarDir, manifest), 'utf8')),
    ),
    Option.map(([, revision]) => revision),
  )

describe('the pins', () => {
  ;['editors/zed/extension.toml', 'editors/helix/languages.toml'].forEach((manifest) =>
    it.effect(`${manifest} pins the commit that last changed the grammar`, () =>
      Effect.map(lastGrammarCommit, (commit) =>
        expect(pinnedRevision(manifest)).toEqual(Option.some(commit)),
      ),
    ),
  )
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))
