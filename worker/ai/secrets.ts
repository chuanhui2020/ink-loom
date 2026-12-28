/** 供应商的 API Key 用主密钥加密后才存库。供应商编号参与校验，密文不能挪给别的记录用 */
const encoder = new TextEncoder();

async function masterKey(env: Env): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(env.MASTER_KEY), (ch) => ch.charCodeAt(0));
  if (raw.length !== 32) throw new Error("MASTER_KEY 必须是 32 字节的 base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export async function sealKey(env: Env, providerId: string, apiKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(providerId) }, await masterKey(env), encoder.encode(apiKey));
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

export async function openKey(env: Env, providerId: string, sealed: string): Promise<string> {
  const [version, iv, data] = sealed.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("密钥格式不对");
  const bytes = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv), additionalData: encoder.encode(providerId) }, await masterKey(env), bytes(data));
  return new TextDecoder().decode(plain);
}
