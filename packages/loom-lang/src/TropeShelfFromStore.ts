import { Array, Effect, Layer, Option, Order, pipe } from 'effect'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { installedTropeVersion, tropeDir } from '@athrio/loom-lang-services/LoomStore'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { TropeShelf, type TropeShelfApi } from './TropePackages'

const loomsIn = (folder: string): ReadonlyArray<Location> =>
  pipe(
    Option.liftThrowable(() => readdirSync(folder))(),
    Option.map((names) =>
      pipe(
        names.filter((name) => name.endsWith('.loom')),
        Array.sort(Order.String),
        Array.map((name) => join(folder, name)),
      ),
    ),
    Option.getOrElse((): ReadonlyArray<Location> => []),
  )

const textsIn = (paths: ReadonlyArray<Location>): ReadonlyMap<Location, string> =>
  new Map(
    Array.getSomes(
      paths.map((path) =>
        Option.map(
          Option.liftThrowable(() => readFileSync(path, 'utf8'))(),
          (text) => [path, text] as const,
        ),
      ),
    ),
  )

const storeShelf: TropeShelfApi = {
  installed: (workspace, tropes) => ({
    key: JSON.stringify(
      tropes.map((id) => [id, Option.getOrNull(installedTropeVersion(id, workspace))]),
    ),
    looms: Effect.sync(() =>
      textsIn(tropes.flatMap((id) => loomsIn(join(tropeDir(id, workspace), 'looms')))),
    ),
  }),
}

export const TropeShelfFromStore = Layer.succeed(TropeShelf, storeShelf)
