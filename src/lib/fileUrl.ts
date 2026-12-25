import { convertFileSrc } from "@tauri-apps/api/core";

/** Streaming URL for a project file (asset protocol), cache-busted by `version`. */
export function assetUrl(path: string, version = 0): string {
  const url = convertFileSrc(path);
  return version ? `${url}${url.includes("?") ? "&" : "?"}v=${version}` : url;
}
