// Text embeddings for incident search. Runs a multilingual model locally (no API key, no data
// leaves the machine): intfloat/multilingual-e5-small, 384 dimensions, Arabic + English.
// The model (~120 MB) downloads from Hugging Face on first use and is cached in MODEL_CACHE.
// Set EMBED_MODEL_PATH to a folder containing Xenova/multilingual-e5-small to run fully offline.
import { pipeline, env } from '@huggingface/transformers';

export const EMBED_MODEL = 'Xenova/multilingual-e5-small';
export const EMBED_DIMS = 384;

if (process.env.MODEL_CACHE) env.cacheDir = process.env.MODEL_CACHE;
if (process.env.EMBED_MODEL_PATH) {
  env.localModelPath = process.env.EMBED_MODEL_PATH;
  env.allowRemoteModels = false;
}

let extractor;
function load() {
  extractor ??= pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' }).catch((e) => {
    extractor = undefined;
    throw new Error(`Embedding model failed to load: ${e.message}`);
  });
  return extractor;
}

// e5 models expect "query: " for search text and "passage: " for stored text
async function embed(texts, kind) {
  const ext = await load();
  const out = await ext(texts.map((t) => `${kind}: ${t}`), { pooling: 'mean', normalize: true });
  return out.tolist().map((v) => v.map((x) => Math.round(x * 1e6) / 1e6));
}

export const embedQuery = async (text) => (await embed([text], 'query'))[0];
export const embedPassages = (texts) => embed(texts, 'passage');
export const warmUp = () => load().then(() => true);
