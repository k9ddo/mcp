/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import type { EnvironmentModuleNode, Plugin, PluginOption } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { MCP_APP_MIME_TYPE } from './app.js'
import type { AppResource } from './app.js'
import { precompileOpenApi } from './openapi/precompile.js'
import type {
  OpenApiCompileSerializationOptions,
  OpenApiPluginOptions
} from './openapi/precompile.js'

export { byOperationId } from './openapi/naming.js'
export type { AppResource }
export type {
  Endpoint,
  HttpMethod,
  JsonObject,
  JsonValue,
  OperationObject
} from './openapi/document.js'
export type { FilterEndpoint, MediaType, ParameterLocation } from './openapi/operations.js'
export type { SelectedMediaType } from './openapi/compile.js'
export type { SchemaDirectionMode } from './openapi/schema.js'
export type {
  OpenApiRuntimeOptions,
  OpenApiRuntimeSerializationOptions,
  OpenApiSource,
  OpenApiSourceFactory
} from './openapi/runtime.js'
export type { OpenApiCompileSerializationOptions, OpenApiPluginOptions }

export interface AppPluginOptions {
  /**
   * Additional Vite plugins to run when bundling each `?source=app` entry
   * (for example, React or Tailwind plugins). `viteSingleFile()` is added
   * automatically after these plugins.
   */
  readonly plugins?: ReadonlyArray<PluginOption>
}

export interface McpViteOptions {
  /**
   * Build-time OpenAPI compilation options for imports using the
   * `?source=openapi` query suffix (for example,
   * `import acme from './openapi.yaml?source=openapi'`).
   */
  readonly openapi?: OpenApiPluginOptions
  /**
   * Build-time MCP App bundling options for imports using the `?source=app`
   * query suffix (for example, `import calculator from './apps/calculator?source=app'`).
   */
  readonly apps?: AppPluginOptions
}

const OPENAPI_VIRTUAL_PREFIX = '\0cloudflare-mcp:openapi:'
const APP_VIRTUAL_PREFIX = '\0cloudflare-mcp:app:'
const VIRTUAL_SUFFIX = '.js'
const RUNTIME_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/openapi-runtime'
const OPENAPI_QUERY_PARAM = 'source=openapi'
const APP_QUERY_PARAM = 'source=app'

function toOpenApiVirtualId(filePath: string): string {
  return `${OPENAPI_VIRTUAL_PREFIX}${filePath}${VIRTUAL_SUFFIX}`
}

function fromOpenApiVirtualId(id: string): string | undefined {
  if (!id.startsWith(OPENAPI_VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(OPENAPI_VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function toAppVirtualId(folderPath: string): string {
  return `${APP_VIRTUAL_PREFIX}${folderPath}${VIRTUAL_SUFFIX}`
}

function fromAppVirtualId(id: string): string | undefined {
  if (!id.startsWith(APP_VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(APP_VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function stripQueryParam(source: string, param: string): string | undefined {
  const queryIndex = source.indexOf('?')
  if (queryIndex === -1) {
    return undefined
  }
  const firstHashIndex = source.indexOf('#')
  if (firstHashIndex !== -1 && firstHashIndex < queryIndex) {
    return undefined
  }
  const hashIndex = source.indexOf('#', queryIndex)
  const base = source.slice(0, queryIndex)
  const query =
    hashIndex === -1 ? source.slice(queryIndex + 1) : source.slice(queryIndex + 1, hashIndex)
  const hash = hashIndex === -1 ? '' : source.slice(hashIndex)
  const parts = query.split('&')
  const filtered = parts.filter((part) => part !== param)
  if (filtered.length === parts.length) {
    return undefined
  }
  const nextQuery = filtered.length > 0 ? `?${filtered.join('&')}` : ''
  return `${base}${nextQuery}${hash}`
}

function stripQueryAndHash(id: string): string {
  const match = /[?#]/.exec(id)
  return match ? id.slice(0, match.index) : id
}

function runtimeModulePath(): string {
  const jsPath = fileURLToPath(new URL('./openapi/runtime.js', import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL('./openapi/runtime.ts', import.meta.url))
}

/**
 * Vite plugin for `@cloudflare/mcp`.
 *
 * - Pre-compiles OpenAPI 3.x and Swagger 2.0 files imported with `?source=openapi`
 *   at build and dev time into an {@link OpenApiSourceFactory} backed by a
 *   minimal runtime, keeping `@scalar/openapi-parser` and the OpenAPI compiler
 *   out of the Worker bundle.
 * - Bundles MCP App HTML entries imported with `?source=app` (either a directory
 *   containing `index.html` or the `index.html` file itself) into a
 *   self-contained single-file {@link AppResource} using `vite-plugin-singlefile`.
 */
export function mcp(options: McpViteOptions = {}): Plugin {
  const runtimePath = runtimeModulePath()
  const importersBySpec = new Map<string, string>()
  const appDependencies = new Map<string, Set<string>>()
  let projectRoot: string | undefined

  return {
    name: 'cloudflare-mcp',
    configResolved(config) {
      projectRoot = config.root
    },
    resolveId: {
      order: 'pre',
      async handler(source, importer, resolveOptions) {
        if (source === RUNTIME_PACKAGE_SPECIFIER) {
          const specPath = importer ? fromOpenApiVirtualId(importer) : undefined
          const candidates = [
            specPath ?? importer,
            specPath ? importersBySpec.get(specPath) : undefined,
            projectRoot ? join(projectRoot, 'package.json') : undefined
          ]
          const tried = new Set<string | undefined>()
          for (const candidate of candidates) {
            if (tried.has(candidate)) {
              continue
            }
            tried.add(candidate)
            const resolved = await this.resolve(source, candidate, {
              ...resolveOptions,
              skipSelf: true
            })
            if (resolved) {
              return resolved
            }
          }
          this.warn(
            `Could not resolve "${RUNTIME_PACKAGE_SPECIFIER}" from the project; falling back to the local plugin path`
          )
          return runtimePath
        }
        if (fromOpenApiVirtualId(source) !== undefined || fromAppVirtualId(source) !== undefined) {
          return source
        }
        const strippedApp = stripQueryParam(source, APP_QUERY_PARAM)
        if (strippedApp !== undefined) {
          if (!importer) {
            return null
          }
          const rawTarget = stripQueryAndHash(strippedApp)
          const candidatePath = resolve(dirname(stripQueryAndHash(importer)), rawTarget)
          // Both `./apps/calc?source=app` and `./apps/calc/index.html?source=app`
          // resolve to the same canonical virtual ID and object identity.
          const entryCandidate =
            basename(candidatePath) === 'index.html'
              ? candidatePath
              : resolve(candidatePath, 'index.html')
          const entry = await realpath(entryCandidate)
          const realRoot = projectRoot ? await realpath(projectRoot) : undefined
          if (!realRoot || !entry.startsWith(`${realRoot}${sep}`) || dirname(entry) === realRoot) {
            this.error('An MCP app must be in a subdirectory of the project root')
          }
          // Virtual ID ends in .js (not .html) so Vite's own HTML transform doesn't run on it.
          return toAppVirtualId(dirname(entry))
        }
        const strippedOpenApi = stripQueryParam(source, OPENAPI_QUERY_PARAM)
        if (strippedOpenApi === undefined) {
          return null
        }
        const resolved = await this.resolve(strippedOpenApi, importer, {
          ...resolveOptions,
          skipSelf: true
        })
        if (!resolved || resolved.external) {
          return null
        }
        const filePath = stripQueryAndHash(resolved.id)
        if (importer !== undefined) {
          importersBySpec.set(filePath, importer)
        }
        return toOpenApiVirtualId(filePath)
      }
    },
    load: {
      order: 'pre',
      async handler(id) {
        const appFolder = fromAppVirtualId(id)
        if (appFolder !== undefined) {
          const name = basename(appFolder)
          const files = new Set<string>([join(appFolder, 'index.html')])
          const result = await build({
            root: appFolder,
            configFile: false,
            publicDir: false,
            envFile: false,
            logLevel: 'error',
            build: { write: false },
            plugins: [
              ...(options.apps?.plugins ?? []),
              viteSingleFile(),
              {
                name: 'cloudflare-mcp:watch-app',
                buildEnd() {
                  for (const moduleId of this.getModuleIds()) {
                    if (moduleId.startsWith('\0')) {
                      continue
                    }
                    const filePath = stripQueryAndHash(moduleId)
                    if (filePath.includes(`${sep}node_modules${sep}`) || !existsSync(filePath)) {
                      continue
                    }
                    files.add(filePath)
                  }
                }
              }
            ]
          })
          const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : undefined
          if (!outputs || outputs.length !== 1) {
            this.error(`Expected a single app build output for ${name}`)
          }
          const [singleOutput] = outputs
          const htmlAsset = singleOutput?.output.find(
            (item) => item.type === 'asset' && item.fileName === 'index.html'
          )
          if (
            !singleOutput ||
            singleOutput.output.length !== 1 ||
            !htmlAsset ||
            htmlAsset.type !== 'asset' ||
            typeof htmlAsset.source !== 'string'
          ) {
            this.error(`Expected a self-contained index.html bundle for ${name}`)
          }
          for (const file of files) {
            this.addWatchFile(file)
          }
          appDependencies.set(id, files)
          const uri = `ui://apps/${encodeURIComponent(name)}/index.html`
          const code = [
            `const html = ${JSON.stringify(htmlAsset.source)}`,
            `const defaultUri = ${JSON.stringify(uri)}`,
            `const defaultMimeType = ${JSON.stringify(MCP_APP_MIME_TYPE)}`,
            'export default {',
            `  name: ${JSON.stringify(name)},`,
            '  uri: defaultUri,',
            '  mimeType: defaultMimeType,',
            '  handle() {',
            '    const uri = this?.uri ?? defaultUri',
            '    const mimeType = this?.mimeType ?? defaultMimeType',
            '    const meta = this?._meta',
            '    return {',
            '      contents: [',
            '        {',
            '          uri,',
            '          mimeType,',
            '          text: html,',
            '          ...(meta !== undefined && { _meta: meta })',
            '        }',
            '      ]',
            '    }',
            '  }',
            '}',
            ''
          ].join('\n')
          return { code, map: { mappings: '' }, moduleType: 'js' }
        }
        const filePath = fromOpenApiVirtualId(id)
        if (filePath === undefined) {
          return null
        }
        this.addWatchFile(filePath)
        const raw = await readFile(filePath, 'utf8')
        const compiled = precompileOpenApi(raw, options.openapi)
        const json = JSON.stringify(compiled)
        const code = [
          `import { createCompiledOpenApi } from ${JSON.stringify(RUNTIME_PACKAGE_SPECIFIER)}`,
          `export default /* @__PURE__ */ createCompiledOpenApi(/* @__PURE__ */ JSON.parse(${JSON.stringify(json)}))`,
          ''
        ].join('\n')
        return { code, map: { mappings: '' }, moduleType: 'js' }
      }
    },
    hotUpdate({ file, modules }) {
      const graph = this.environment.moduleGraph
      const invalidated: Array<EnvironmentModuleNode> = []
      const openApiMod = graph.getModuleById(toOpenApiVirtualId(file))
      if (openApiMod) {
        graph.invalidateModule(openApiMod)
        invalidated.push(openApiMod)
      }
      for (const [id, files] of appDependencies) {
        if (!files.has(file)) {
          continue
        }
        const appMod = graph.getModuleById(id)
        if (appMod) {
          graph.invalidateModule(appMod)
          invalidated.push(appMod)
        }
      }
      if (invalidated.length === 0) {
        return
      }
      return [...new Set([...modules, ...invalidated])]
    }
  }
}
