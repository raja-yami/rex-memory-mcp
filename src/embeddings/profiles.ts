export interface EmbeddingProfile {
  id: string;
  modelId: string;
  dimensions: number;
  queryPrefix: string;
  documentPrefix: string;
  approxDownloadMb: number;
  languages: readonly string[];
}

const profiles: readonly EmbeddingProfile[] = [
  {
    id: "default", modelId: "Xenova/all-MiniLM-L6-v2", dimensions: 384,
    queryPrefix: "", documentPrefix: "", approxDownloadMb: 24, languages: ["en"],
  },
  {
    id: "multilingual-e5-small", modelId: "Xenova/multilingual-e5-small", dimensions: 384,
    queryPrefix: "query: ", documentPrefix: "passage: ", approxDownloadMb: 135,
    languages: ["id", "en", "multilingual"],
  },
];

export function resolveProfile(raw?: string): EmbeddingProfile {
  const id = raw?.trim() || "default";
  const profile = profiles.find(p => p.id === id);
  if (!profile) throw new Error("Invalid REX_EMBEDDING_PROFILE. Choose " + profiles.map(p => p.id).join(", "));
  return profile;
}

// Preserve legacy rex_meta keys for every unprefixed model, including custom IDs.
export function indexIdentity(config: { embeddingModel: string; embeddingProfile: EmbeddingProfile }): string {
  const id = config.embeddingProfile.id;
  return id === "default" ? config.embeddingModel : config.embeddingModel + "#profile=" + id;
}
