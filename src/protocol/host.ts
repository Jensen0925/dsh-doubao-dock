/** Harness 0.2 reads maxBytes. 0.3 splits the same budget into a limit and a preferred target. */
export function hostImageTarget(width: number, height: number, maxBytes: number) {
  return { width, height, maxBytes, maxImageBytes: maxBytes, imageTargetBytes: maxBytes }
}

/** Optional host dependency; standalone tests never need the Harness installed. */
export class FallbackLlmAdapter {
  providerInfo(provider: string): object { return { id: provider, name: provider } }
  providerRetryPolicy(): unknown { return undefined }
  imageRequestPricing(): unknown { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }): object {
    return hostImageTarget(image.width, image.height, image.bytes)
  }
  async listModels(_provider: string): Promise<unknown[]> { return [] }
  async resolveModel(provider: string, model: string): Promise<object> { return { provider, id: model, name: model } }
  prepareCall(): never { throw new Error('prepareCall must be implemented') }
}

const packageName = '@deepseek-ai/dsh-llm'
let base: new () => object = FallbackLlmAdapter
let attribution = (): Record<string, string> => ({
  'user-agent': 'deepseek-harness (+https://github.com/deepseek-ai/deepseek-harness) dsh-doubao-dock/0.10.0',
})
try {
  const host = await import(packageName) as Record<string, unknown>
  if (typeof host.LlmAdapter === 'function') base = host.LlmAdapter as new () => object
  if (typeof host.attributionHeaders === 'function') attribution = host.attributionHeaders as () => Record<string, string>
} catch (error) {
  // Only absent optional packages may use the fallback; a broken installed host must surface.
  const failure = error as { code?: string; message?: string }
  if ((failure.code !== 'ERR_MODULE_NOT_FOUND' && failure.code !== 'MODULE_NOT_FOUND')
    || !failure.message?.includes(packageName)) throw error
}
export const LlmAdapterBase = base
export const hostAttributionHeaders = (): Record<string, string> => attribution()
