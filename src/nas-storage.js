// Provider adapter. The caller supplies the current user's Supabase access token.
// No S3 credentials ever enter the client bundle. Disabled unless explicitly configured.
export function createNasStorage({ baseUrl, app, getToken, fetcher = fetch }) {
  const root = String(baseUrl || "").replace(/\/$/, "");
  async function request(bucket, path, method, { body, type, query = {} } = {}) {
    const token = await getToken();
    if (!token) throw Error("Inicia sesión para acceder a los archivos.");
    const params = new URLSearchParams({ app, bucket, ...(path ? { path } : {}), ...query });
    const response = await fetcher(`${root}/v1/object?${params}`, { method, headers: { Authorization: `Bearer ${token}`, ...(type ? { "Content-Type": type } : {}) }, body, cache: "no-store" });
    if (!response.ok) throw Object.assign(Error(`No se pudo acceder al archivo (${response.status}).`), { status: response.status });
    return response;
  }
  const result = async fn => { try { return { data: await fn(), error: null }; } catch (error) { return { data: null, error }; } };
  const signed = async (bucket, path, seconds, download) => {
    const { token } = await (await request(bucket, path, "GET", { query: { signed: "1", ttl: String(seconds) } })).json();
    const url = new URL(`${root}/v1/read`);
    url.searchParams.set("token", token);
    if (download) url.searchParams.set("download", typeof download === "string" ? download : "archivo");
    return url.toString();
  };
  return { from(bucket) { return {
    upload: (path, file, options = {}) => result(async () => { await request(bucket, path, "POST", { body: file, type: options.contentType || file.type || "application/octet-stream", query: options.upsert ? { upsert: "1" } : {} }); return { path }; }),
    update: (path, file, options = {}) => result(async () => { await request(bucket, path, "PUT", { body: file, type: options.contentType || file.type || "application/octet-stream" }); return { path }; }),
    download: path => result(async () => (await request(bucket, path, "GET")).blob()),
    info: path => result(async () => { const r = await request(bucket, path, "HEAD"); return { size: Number(r.headers.get("content-length")), metadata: { size: Number(r.headers.get("content-length")) } }; }),
    remove: paths => result(async () => { for (const path of paths) { try { await request(bucket, path, "DELETE"); } catch (error) { if (error.status !== 404) throw error; } } return paths.map(name => ({ name })); }),
    createSignedUrl: (path, seconds, options = {}) => result(async () => ({ signedUrl: await signed(bucket, path, seconds, options.download) })),
    createSignedUrls: (paths, seconds) => result(async () => Promise.all(paths.map(async path => ({ path, signedUrl: await signed(bucket, path, seconds), error: null })))),
    list: (prefix = "", options = {}) => result(async () => {
      const limit = Math.min(100, options.limit || 100), offset = options.offset || 0;
      let cursor, items = [];
      do {
        const page = await (await request(bucket, "", "GET", { query: { list: "1", prefix: prefix ? prefix + "/" : "", limit: "100", ...(cursor ? { cursor } : {}) } })).json();
        items.push(...page.items); cursor = page.cursor;
      } while (cursor && items.length < offset + limit);
      return items.slice(offset, offset + limit).map(x => ({ ...x, id: x.name, name: prefix ? x.name.slice(prefix.length + 1) : x.name, created_at: x.updated_at, metadata: { size: x.size } }));
    }),
  }; } };
}

export function wrapSupabaseStorage(client, { url, app, token }) {
  if (!url) return client;
  const storage = createNasStorage({ baseUrl: url, app, getToken: async () => token || (await client.auth.getSession()).data.session?.access_token });
  return new Proxy(client, { get(target, prop) { if (prop === "storage") return storage; const value = Reflect.get(target, prop, target); return typeof value === "function" ? value.bind(target) : value; } });
}
