import { createClient } from "@supabase/supabase-js";
import { getDocumentMimeType, prepareDocumentFile, validateDocumentFile } from "./documentAnalysis.js";
import { hashDocumentFile } from "./transactions.js";
import { createStorageThumbnail, thumbnailPath } from "./storageThumbnails.js";
import { archiveDocumentAttachments, getSupportingDocuments, maxMaintenanceDocuments } from "./documentAttachments.js";
import { parseWeeklyBankAmounts } from "./weeklyBankAmounts.js";
import { archiveFineDocuments, getFineDocuments } from "./fineDocuments.js";
import { wrapSupabaseStorage } from "./nas-storage.js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? "";
const supabasePublishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";

// Supabase puede consumir el hash de recuperación durante la inicialización
// del cliente antes de que React monte la aplicación. Conservamos esta
// intención al principio para que el primer acceso abra el formulario de
// cambio de contraseña y no se trate como un inicio de sesión normal.
const hasInitialPasswordRecoveryIntent = () => {
  if (typeof window === "undefined") return false;
  const searchParams = new URLSearchParams(window.location.search ?? "");
  const hashParams = new URLSearchParams((window.location.hash ?? "").replace(/^#/, ""));
  return searchParams.get("type") === "recovery"
    || hashParams.get("type") === "recovery"
    || searchParams.has("code");
};

export const initialPasswordRecoveryIntent = hasInitialPasswordRecoveryIntent();

// Evita que el navegador o una capa intermedia reutilice respuestas de perfil,
// funciones, documentos o transacciones que ya han cambiado en Supabase.
const noStoreFetch = (input, init = {}) => fetch(input, { ...init, cache: "no-store" });

const hasValidSupabaseUrl = (() => {
  try {
    const parsedUrl = new URL(supabaseUrl);
    return parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
  } catch {
    return false;
  }
})();

export const isSupabaseConfigured = Boolean(hasValidSupabaseUrl && supabasePublishableKey);

export const supabase = isSupabaseConfigured
  ? wrapSupabaseStorage(createClient(supabaseUrl, supabasePublishableKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
      global: { fetch: noStoreFetch },
    }), { url: import.meta.env.VITE_NAS_STORAGE_URL, app: "fleet" })
  : null;

const appRealtimeTables = ({ userId, isAdmin }) => {
  if (isAdmin) {
    return [
      "profiles",
      "driver_entries",
      "transactions",
      "documents",
      "driver_daily_comparison",
      "maintenance_reports",
      "driver_period_financials",
      "commission_reports",
      "net_expenses",
      "net_expense_overrides",
    ].map((table) => ({ table }));
  }
  return [
    { table: "profiles", filter: `id=eq.${userId}` },
    { table: "driver_entries", filter: `driver_id=eq.${userId}` },
    { table: "documents", filter: `owner_id=eq.${userId}` },
    // This table contains only daily totals/counts, never another driver's
    // identity or raw document data.
    { table: "driver_daily_comparison" },
    // RLS narrows this stream to the driver's assigned vehicle, so both
    // drivers receive the history without exposing notices from other cars.
    { table: "maintenance_reports" },
  ];
};

/**
 * Subscribe to the tables that can change a visible app screen. Postgres
 * Changes still respects each table's RLS policies, so a driver only receives
 * events for their own records plus the maintenance history of their assigned
 * vehicle while the administrator receives the fleet stream. The caller owns
 * the refresh strategy and must dispose the returned channel when its screen
 * unmounts.
 */
export const subscribeToAppChanges = ({ userId, isAdmin = false, onChange, onStatus } = {}) => {
  if (!supabase || !userId) return () => {};
  const channel = supabase.channel(`app-sync-${isAdmin ? "admin" : "driver"}-${userId}`);
  appRealtimeTables({ userId, isAdmin }).forEach(({ table, filter }) => {
    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table, ...(filter ? { filter } : {}) },
      (payload) => onChange?.({ table, payload }),
    );
  });
  channel.subscribe((status, error) => onStatus?.(status, error));
  return () => {
    supabase.removeChannel(channel);
  };
};

export const getProfile = async (user) => {
  if (!supabase || !user?.id) return { data: null, error: new Error("Supabase no está configurado.") };
  const result = await supabase
    .from("profiles")
    .select("id, full_name, role, email, vehicle_plate, active, must_change_password, created_at, updated_at")
    .eq("id", user.id)
    .maybeSingle();
  return result;
};

export const roleFromUser = (user, profile) => user?.app_metadata?.role ?? profile?.role ?? "driver";

const safeFileName = (value = "documento") => String(value)
  .normalize("NFD")
  .replace(/\p{Diacritic}/gu, "")
  .replace(/[^a-zA-Z0-9._-]+/g, "-")
  .replace(/-+/g, "-")
  .replace(/^-|-$/g, "")
  .slice(0, 100) || "documento";

const documentRecordColumns = "id, owner_id, category, vehicle_plate, file_path, file_name, mime_type, file_size, file_hash, document_date, extracted_data, field_confidence, overall_confidence, status, created_at, updated_at";
const maintenanceReportColumns = "id, reporter_id, reporter_name, vehicle_plate, note, photo_path, photo_name, photo_mime_type, photo_size, status, created_at, updated_at";
const transactionRecordColumns = "id, type, occurred_on, amount, driver_id, vehicle_plate, source_document_id, category, metadata, dedupe_key, created_at";
const driverEntryRecordColumns = "id, driver_id, vehicle_plate, entry_date, billing, billing_override, cash_collected, tips, fuel_cost, fuel_liters, odometer_km, tolls, refunds, wash_expenses, other_expenses, notes, manual_overrides, created_at, updated_at";
const driverDailyComparisonColumns = "entry_date, total_km, drivers_with_km, total_consumption, drivers_with_consumption, total_km_per_connection_hour, drivers_with_km_per_connection_hour, updated_at";

// A signed URL is a short-lived capability, not the file itself. Keeping the
// capability in memory prevents every React render, route change or realtime
// event from asking Storage to sign the same object again. The cache key also
// includes the transform so a thumbnail and its original never get mixed.
const storageUrlCache = new Map();
const storageUrlSafetyWindowMs = 60 * 1000;
supabase?.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_OUT") storageUrlCache.clear();
});

export const createCachedStorageUrl = async ({ bucket, path, expiresIn = 3600, transform = null } = {}) => {
  if (!supabase || !bucket || !path) return { signedUrl: "", error: new Error("Archivo no disponible.") };
  const normalizedExpiresIn = Math.max(60, Number(expiresIn) || 3600);
  const transformKey = transform ? JSON.stringify(transform) : "original";
  const cacheKey = `${bucket}:${path}:${transformKey}`;
  const now = Date.now();
  const cached = storageUrlCache.get(cacheKey);
  if (cached?.promise) return cached.promise;
  if (cached?.error && cached.expiresAt > now) return { signedUrl: "", error: cached.error };
  if (cached?.signedUrl && cached.expiresAt > now + storageUrlSafetyWindowMs) {
    return { signedUrl: cached.signedUrl, error: null };
  }

  const request = supabase.storage
    .from(bucket)
    .createSignedUrl(transform ? thumbnailPath(path) : path, normalizedExpiresIn)
    .then(({ data, error }) => {
      if (error || !data?.signedUrl) {
        const failure = error ?? new Error("No se ha podido firmar el archivo.");
        storageUrlCache.set(cacheKey, { error: failure, expiresAt: Date.now() + 60_000 });
        return { signedUrl: "", error: failure };
      }
      storageUrlCache.set(cacheKey, {
        signedUrl: data.signedUrl,
        expiresAt: Date.now() + Math.max(60, normalizedExpiresIn - 60) * 1000,
      });
      return { signedUrl: data.signedUrl, error: null };
    })
    .catch((error) => {
      storageUrlCache.set(cacheKey, { error, expiresAt: Date.now() + 60_000 });
      return { signedUrl: "", error };
    });
  storageUrlCache.set(cacheKey, { promise: request });
  return request;
};

export const clearCachedStorageUrl = ({ bucket = "", path = "" } = {}) => {
  const prefix = `${bucket}:${path}:`;
  [...storageUrlCache.keys()].forEach((key) => {
    if (key.startsWith(prefix)) storageUrlCache.delete(key);
  });
};

const uploadStorageThumbnail = async (bucket, path, file) => {
  const thumbnail = await createStorageThumbnail(file);
  if (!thumbnail) return;
  const { error } = await supabase.storage.from(bucket).upload(thumbnailPath(path), thumbnail, {
    contentType: thumbnail.type, cacheControl: "86400", upsert: false,
  });
  if (!error) clearCachedStorageUrl({ bucket, path });
};

export const getTransactionRecord = async (id) => {
  if (!supabase || !id) return { data: null, error: null };
  return supabase.from("transactions").select(transactionRecordColumns).eq("id", id).maybeSingle();
};

export const getDriverEntryRecord = async ({ id, driverId = "" } = {}) => {
  if (!supabase || !id) return { data: null, error: null };
  let query = supabase.from("driver_entries").select(driverEntryRecordColumns).eq("id", id);
  if (driverId) query = query.eq("driver_id", driverId);
  return query.maybeSingle();
};

export const getDocumentRecord = async ({ id, ownerId = "" } = {}) => {
  if (!supabase || !id) return { data: null, error: null };
  let query = supabase.from("documents").select(documentRecordColumns).eq("id", id);
  if (ownerId) query = query.eq("owner_id", ownerId);
  return query.maybeSingle();
};

export const getMaintenanceReportRecord = async (id) => {
  if (!supabase || !id) return { data: null, error: null };
  return supabase.from("maintenance_reports").select(maintenanceReportColumns).eq("id", id).maybeSingle();
};

export const listDriverDailyComparisons = async ({ startDate = "", endDate = "" } = {}) => {
  if (!supabase) return { data: [], error: null };
  let query = supabase
    .from("driver_daily_comparison")
    .select(driverDailyComparisonColumns)
    .order("entry_date", { ascending: true });
  if (startDate) query = query.gte("entry_date", startDate);
  if (endDate) query = query.lte("entry_date", endDate);
  return query;
};

const randomUploadToken = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const maintenancePhotoMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const getMaintenancePhotoMimeType = (file) => {
  const explicitType = String(file?.type ?? "").split(";", 1)[0].trim().toLocaleLowerCase("es");
  const extension = String(file?.name ?? "").split(".").pop()?.toLocaleLowerCase("es") ?? "";
  if (explicitType && explicitType !== "application/octet-stream" && explicitType !== "image/*") {
    if (explicitType === "image/jpg") return "image/jpeg";
    return maintenancePhotoMimeTypes.has(explicitType) ? explicitType : "";
  }
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif" })[extension] ?? "";
};

export const validateMaintenancePhotoFile = (file) => {
  if (!file) return { valid: false, message: "No se ha seleccionado ninguna fotografía." };
  const mimeType = getMaintenancePhotoMimeType(file);
  if (!mimeType) return { valid: false, message: "Fotografía no compatible. Selecciona JPG, PNG, WEBP, HEIC o HEIF." };
  if (file.size > 8 * 1024 * 1024) return { valid: false, message: "La fotografía supera el límite de 8 MB." };
  return { valid: true, mimeType };
};

/**
 * PostgREST commonly caps a response at 1,000 rows. Every operational list
 * uses this helper so a busy fleet does not silently lose older documents,
 * entries, transactions or notices from the visible application.
 */
export const fetchAllSupabaseRows = async (queryFactory, { pageSize = 500, maxRows = 100000 } = {}) => {
  if (!supabase) return { data: [], error: null };
  const safePageSize = Math.max(1, Math.min(1000, Number(pageSize) || 500));
  const safeMaxRows = Math.max(safePageSize, Number(maxRows) || 100000);
  const rows = [];
  for (let offset = 0; offset < safeMaxRows; offset += safePageSize) {
    const { data, error } = await queryFactory().range(offset, Math.min(offset + safePageSize - 1, safeMaxRows - 1));
    if (error) return { data: null, error };
    const page = data ?? [];
    rows.push(...page);
    if (page.length < safePageSize) return { data: rows, error: null };
  }
  return { data: rows, error: new Error("La lista supera el límite de seguridad de registros cargables.") };
};

const findDocumentByHash = async (ownerId, fileHash) => {
  if (!fileHash) return null;
  const { data, error } = await supabase
    .from("documents")
    .select(documentRecordColumns)
    .eq("owner_id", ownerId)
    .eq("file_hash", fileHash)
    .maybeSingle();
  if (error) throw error;
  return data ?? null;
};

const refreshPendingDocument = async (document, values) => {
  if (!document) return document;
  // A re-review of the same original file must update the extracted fields
  // as well as its central movements. Keep an already approved document
  // approved while replacing its review values; otherwise a corrected amount
  // would be written only to transactions and the archived document would
  // display stale data on the next reload.
  const { data, error } = await supabase
    .from("documents")
    .update({ ...values, extracted_data: { ...values.extracted_data, ...(getSupportingDocuments(document).length ? { supportingDocuments: getSupportingDocuments(document) } : {}) }, status: document.status === "approved" ? "approved" : "review", updated_at: new Date().toISOString() })
    .eq("id", document.id)
    .select(documentRecordColumns)
    .single();
  if (error) throw error;
  return data;
};

const archiveSupportingFiles = (document, files, persist) => archiveDocumentAttachments({
  document, files, persist,
  createPath: (file) => {
    const prefix = document.file_path ? document.file_path.split("/").slice(0, -1).join("/") : `${document.owner_id}/${document.category}/${document.document_date || "undated"}`;
    return `${prefix}/${randomUploadToken()}-${safeFileName(file.name)}`;
  },
  upload: async (path, file) => {
    const { error } = await supabase.storage.from("documents").upload(path, file, { contentType: getDocumentMimeType(file), upsert: false });
    if (error) throw error;
    await uploadStorageThumbnail("documents", path, file).catch(() => undefined);
  },
  remove: async (paths) => {
    const { error } = await supabase.storage.from("documents").remove(paths.flatMap((path) => [path, thumbnailPath(path)]));
    if (error) throw error;
  },
});

export const appendDocumentAttachments = async (documentId, files) => {
  if (!supabase || !documentId || !files?.length) throw new Error("Selecciona los archivos de la actuación antes de guardarlos.");
  const { data: document, error } = await getDocumentRecord({ id: documentId });
  if (error || !document) throw error || new Error("La actuación ya no está disponible.");
  return archiveSupportingFiles(document, files, async (attachments) => {
    // Only change attachment metadata: never re-confirm or duplicate movements.
    let latest = document;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) {
        const response = await getDocumentRecord({ id: documentId });
        if (response.error || !response.data) throw response.error || new Error("No se ha podido recargar la actuación.");
        latest = response.data;
      }
      const merged = [...new Map([...getSupportingDocuments(latest), ...attachments].map((entry) => [entry.path, entry])).values()];
      if (merged.length + 1 > maxMaintenanceDocuments) throw new Error(`Máximo ${maxMaintenanceDocuments} documentos por actuación.`);
      let query = supabase.from("documents").update({ extracted_data: { ...latest.extracted_data, supportingDocuments: merged }, updated_at: new Date().toISOString() }).eq("id", documentId);
      if (latest.updated_at) query = query.eq("updated_at", latest.updated_at);
      const { data, error: updateError } = await query.select(documentRecordColumns).maybeSingle();
      if (updateError) throw updateError;
      if (data) return data;
    }
    throw new Error("La actuación ha cambiado en otro dispositivo. Vuelve a intentarlo.");
  });
};

export const uploadDocumentRecord = async ({ ownerId, category, vehiclePlate, file, additionalFiles = [], fileHash = null, documentDate = null, extractedData = {}, fieldConfidence = {}, overallConfidence = null, status = "review" }) => {
  if (!supabase || !ownerId || !file) throw new Error("No se puede guardar el documento sin una sesión activa.");
  const storedFile = await prepareDocumentFile(file);
  const validation = validateDocumentFile(storedFile, "upload");
  if (!validation.valid) throw new Error(validation.message);
  const mimeType = getDocumentMimeType(storedFile);
  let resolvedFileHash = fileHash;
  if (!resolvedFileHash) {
    try {
      resolvedFileHash = await hashDocumentFile(file);
    } catch {
      resolvedFileHash = "";
    }
  }
  const documentValues = {
    category,
    vehicle_plate: vehiclePlate || null,
    file_name: storedFile.name || "documento",
    mime_type: mimeType,
    file_size: storedFile.size || 0,
    document_date: documentDate || null,
    extracted_data: extractedData,
    field_confidence: fieldConfidence,
    overall_confidence: overallConfidence,
  };
  const existingDocument = await findDocumentByHash(ownerId, resolvedFileHash);
  if (existingDocument) {
    if (additionalFiles.length) throw new Error("Esta factura ya está registrada. Ábrela para añadir sus nuevos adjuntos sin duplicar el gasto.");
    return refreshPendingDocument(existingDocument, documentValues);
  }

  // The date is part of the private object path so Storage policies can apply
  // the same current-week rule as the documents and ledger tables before the
  // document row exists.
  const safeDocumentDate = /^\d{4}-\d{2}-\d{2}$/.test(String(documentDate ?? "")) ? String(documentDate) : "undated";
  const path = `${ownerId}/${category}/${safeDocumentDate}/${randomUploadToken()}-${safeFileName(storedFile.name)}`;
  const { error: uploadError } = await supabase.storage
    .from("documents")
    .upload(path, storedFile, { contentType: mimeType, upsert: false });
  if (uploadError) throw uploadError;

  await uploadStorageThumbnail("documents", path, storedFile).catch(() => undefined);

  const pendingDocument = { owner_id: ownerId, ...documentValues, file_path: path, file_hash: resolvedFileHash || null, status };
  try {
    return await archiveSupportingFiles(pendingDocument, additionalFiles, async (attachments) => {
      const { data, error } = await supabase.from("documents")
        .insert({ ...pendingDocument, extracted_data: { ...extractedData, ...(attachments.length ? { supportingDocuments: attachments } : {}) } })
        .select(documentRecordColumns).single();
      if (error) throw error;
      return data;
    });
  } catch (error) {
    await supabase.storage.from("documents").remove([path, thumbnailPath(path)]);
    if (!additionalFiles.length && resolvedFileHash && (error.code === "23505" || /file_hash|duplicad/i.test(error.message ?? ""))) {
      const racedDocument = await findDocumentByHash(ownerId, resolvedFileHash);
      if (racedDocument) return refreshPendingDocument(racedDocument, documentValues);
    }
    throw error;
  }
};

const netExpenseColumns = "id, version, created_by, period_key, vehicle_plate, label, category_key, cadence, amount, expense_date, photo_path, photo_name, photo_mime_type, extraction, created_at";

export const listNetExpenses = () => {
  if (!supabase) return Promise.resolve({ data: [], error: new Error("No hay sesión activa.") });
  return fetchAllSupabaseRows(() => supabase.from("net_expenses").select(netExpenseColumns).order("created_at", { ascending: false }));
};

export const createNetExpense = async ({ createdBy, periodKey, plate, label, categoryKey = "", cadence = "Manual", amount, date, photoFile = null, extraction = {} }) => {
  if (!supabase || !createdBy) throw new Error("Inicia sesión para guardar el gasto.");
  const storedPhoto = photoFile ? await prepareDocumentFile(photoFile) : null;
  let photoPath = null;
  let photoMimeType = null;
  if (storedPhoto) {
    const validation = validateDocumentFile(storedPhoto, "camera");
    if (!validation.valid) throw new Error(validation.message);
    photoMimeType = getDocumentMimeType(storedPhoto);
    photoPath = `${createdBy}/net-expenses/${randomUploadToken()}-${safeFileName(storedPhoto.name || "justificante.webp")}`;
    const { error: uploadError } = await supabase.storage.from("net-expense-documents").upload(photoPath, storedPhoto, { contentType: photoMimeType, upsert: false });
    if (uploadError) throw uploadError;
  }
  const { data, error } = await supabase.from("net_expenses").insert({
    created_by: createdBy,
    period_key: periodKey,
    vehicle_plate: plate,
    label,
    category_key: categoryKey,
    cadence,
    amount,
    expense_date: date,
    photo_path: photoPath,
    photo_name: storedPhoto?.name ?? null,
    photo_mime_type: photoMimeType,
    extraction,
  }).select(netExpenseColumns).single();
  if (error) {
    if (photoPath) await supabase.storage.from("net-expense-documents").remove([photoPath]);
    throw error;
  }
  return data;
};

export const updateNetExpense = async (original, changes) => {
  if (!supabase || !original?.id) throw new Error("Inicia sesión para editar el gasto.");
  const {data,error}=await supabase.from("net_expenses").update({label:changes.label,category_key:changes.categoryKey??original.category_key,cadence:changes.cadence??original.cadence,amount:changes.amount,expense_date:changes.date,version:original.version+1}).eq("id",original.id).eq("version",original.version).select(netExpenseColumns).maybeSingle();
  if(error)throw error;if(!data)throw new Error("El gasto cambió en otro dispositivo. Cierra y vuelve a abrir Neto antes de editar.");return data;
};
export const listNetExpenseOverrides = () => !supabase?Promise.resolve({data:[],error:new Error("No hay sesión activa.")}):fetchAllSupabaseRows(()=>supabase.from("net_expense_overrides").select("*").order("id"));
export const saveNetExpenseOverride = async (values,original=null) => {
 if(!supabase)throw new Error("Inicia sesión para editar el concepto.");
 const payload={period_key:values.periodKey,vehicle_plate:values.plate,expense_key:values.expenseKey,breakdown_key:values.breakdownKey,driver_label:values.driverLabel,concept:values.concept,amount:values.amount,expense_date:values.date,version:(original?.version??0)+1};
 const query=original?supabase.from("net_expense_overrides").update(payload).eq("id",original.id).eq("version",original.version):supabase.from("net_expense_overrides").insert({...payload,created_by:values.createdBy});
 const {data,error}=await query.select("*").maybeSingle();if(error)throw error;if(!data)throw new Error("El concepto cambió en otro dispositivo. Vuelve a abrir Neto.");return data;
};

export const deleteNetExpense = async (expense) => {
  if (!supabase || !expense?.id) throw new Error("No se puede borrar el gasto sin una sesión activa.");
  const { error } = await supabase.from("net_expenses").delete().eq("id", expense.id);
  if (error) throw error;
  if (expense.photo_path) {
    const { error: storageError } = await supabase.storage.from("net-expense-documents").remove([expense.photo_path]);
    clearCachedStorageUrl({ bucket: "net-expense-documents", path: expense.photo_path });
    if (storageError) return { warning: "Se borró el gasto, pero no se pudo retirar su archivo privado." };
  }
  return { warning: "" };
};

const driverFineColumns = "id, created_by, driver_id, vehicle_plate, fine_date, amount, note, photo_path, photo_name, photo_mime_type, attachments, created_at";

export const listDriverFines = () => {
  if (!supabase) return Promise.resolve({ data: [], error: new Error("No hay sesión activa.") });
  return fetchAllSupabaseRows(() => supabase.from("driver_fines").select(driverFineColumns).order("fine_date", { ascending: false }));
};

export const createDriverFine = async ({ createdBy, driverId, plate, date, amount = 0, note = "", photoFile, files = photoFile ? [photoFile] : [] }) => {
  if (!supabase || !createdBy || !driverId) throw new Error("Selecciona un conductor para registrar la multa.");
  return archiveFineDocuments({
    files,
    prepare: async (file) => {
      const stored = await prepareDocumentFile(file, { allowHeic: true });
      const validation = validateDocumentFile(stored);
      if (!validation.valid) throw new Error(`${file.name}: ${validation.message}`);
      if (validation.kind === "image" && stored.type !== "image/webp") throw new Error("No se ha podido convertir la foto a WebP.");
      return stored;
    },
    upload: async (file) => {
      const path = `${createdBy}/driver-fines/${randomUploadToken()}-${safeFileName(file.name)}`;
      const mimeType = getDocumentMimeType(file);
      const { error } = await supabase.storage.from("driver-fines").upload(path, file, { contentType: mimeType, upsert: false });
      if (error) throw error;
      return { path, name: file.name, mimeType };
    },
    remove: async (paths) => { const { error } = await supabase.storage.from("driver-fines").remove(paths); if (error) throw error; },
    persist: async ([first, ...attachments]) => {
      const { data, error } = await supabase.from("driver_fines").insert({
        created_by: createdBy, driver_id: driverId, vehicle_plate: plate, fine_date: date,
        amount: Math.max(0, Number(amount) || 0), note: String(note).trim(),
        photo_path: first.path, photo_name: first.name, photo_mime_type: first.mimeType, attachments,
      }).select(driverFineColumns).single();
      if (error) throw error;
      return data;
    },
  });
};

export const deleteDriverFine = async (fine) => {
  if (!supabase || !fine?.id) throw new Error("No se puede borrar la multa sin una sesión activa.");
  const { error } = await supabase.from("driver_fines").delete().eq("id", fine.id);
  if (error) throw error;
  const paths = getFineDocuments(fine).map((document) => document.path);
  const { error: storageError } = paths.length ? await supabase.storage.from("driver-fines").remove(paths) : {};
  paths.forEach((path) => clearCachedStorageUrl({ bucket: "driver-fines", path }));
  return storageError?.message || "";
};

export const confirmDocumentTransactions = async (documentId, operations) => {
  if (!supabase || !documentId || !Array.isArray(operations)) throw new Error("No hay operaciones válidas para guardar.");
  const { data, error } = await supabase.rpc("confirm_document_transactions", { p_document_id: documentId, p_operations: operations });
  if (error) throw error;
  return data;
};

export const reassignDriverDocumentDate = async (documentId, targetDate) => {
  if (!supabase || !documentId || !targetDate) throw new Error("No se puede cambiar el día sin una sesión activa, un documento y una fecha.");
  const { data, error } = await supabase.rpc("reassign_driver_document_date", {
    p_document_id: documentId,
    p_target_date: targetDate,
  });
  if (error) throw error;
  return data;
};

export const deleteDocumentRecord = async (document) => {
  if (!supabase || !document?.id) throw new Error("No se puede borrar el documento sin una sesión activa.");
  const latest = await getDocumentRecord({ id: document.id });
  if (latest.error) throw latest.error;
  const supportingDocuments = getSupportingDocuments(latest.data || document);
  const { data, error } = await supabase.rpc("delete_document_with_cleanup", { p_document_id: document.id });
  if (error) throw error;
  let storageError = null;
  const filePath = document.file_path || data?.file_path || "";
  const paths = [...new Set([filePath, ...supportingDocuments.map((entry) => entry.path)].filter(Boolean))];
  if (paths.length) {
    const result = await supabase.storage.from("documents").remove(paths.flatMap((path) => [path, thumbnailPath(path)]));
    paths.forEach((path) => clearCachedStorageUrl({ bucket: "documents", path }));
    storageError = result.error ?? null;
  }
  return { ...(data ?? {}), deleted: true, storageError: storageError?.message || "" };
};

export const listMaintenanceReports = async ({ vehiclePlate = "", reporterId = "", updatedSince = "", limit = null } = {}) => {
  if (!supabase) return { data: [], error: null };
  const queryFactory = () => {
    let query = supabase
      .from("maintenance_reports")
      .select(maintenanceReportColumns)
      .order("created_at", { ascending: false });
    if (vehiclePlate) query = query.eq("vehicle_plate", vehiclePlate);
    if (reporterId) query = query.eq("reporter_id", reporterId);
    if (updatedSince) query = query.gte("updated_at", updatedSince);
    return Number.isFinite(Number(limit)) && Number(limit) > 0 ? query.limit(Number(limit)) : query;
  };
  return Number.isFinite(Number(limit)) && Number(limit) > 0
    ? queryFactory()
    : fetchAllSupabaseRows(queryFactory);
};

export const createMaintenanceReport = async ({ reporterId, vehiclePlate, note = "", photoFile = null, status = "pending" } = {}) => {
  if (!supabase || !reporterId || !vehiclePlate) throw new Error("Falta la asociación del conductor o la matrícula.");
  const trimmedNote = String(note ?? "").trim();
  if (!trimmedNote && !photoFile) throw new Error("Escribe una incidencia o añade una fotografía.");
  const normalizedStatus = ["pending", "reviewed", "resolved"].includes(status) ? status : "pending";
  const storedPhoto = photoFile ? await prepareDocumentFile(photoFile) : null;
  const photoValidation = storedPhoto ? validateMaintenancePhotoFile(storedPhoto) : { valid: true, mimeType: "" };
  if (!photoValidation.valid) throw new Error(photoValidation.message);

  let photoPath = null;
  if (storedPhoto) {
    const pathPlate = safeFileName(vehiclePlate).toLowerCase() || "vehiculo";
    photoPath = `${reporterId}/${pathPlate}/${randomUploadToken()}-${safeFileName(storedPhoto.name || "incidencia.webp")}`;
    const { error: uploadError } = await supabase.storage
      .from("maintenance-reports")
      .upload(photoPath, storedPhoto, { contentType: photoValidation.mimeType, upsert: false });
    if (uploadError) throw uploadError;
    await uploadStorageThumbnail("maintenance-reports", photoPath, storedPhoto).catch(() => undefined);
  }

  const { data, error } = await supabase
    .from("maintenance_reports")
    .insert({
      reporter_id: reporterId,
      vehicle_plate: vehiclePlate,
      note: trimmedNote,
      photo_path: photoPath,
      photo_name: storedPhoto?.name || null,
      photo_mime_type: storedPhoto ? photoValidation.mimeType : null,
      photo_size: storedPhoto?.size || 0,
      status: normalizedStatus,
      updated_at: new Date().toISOString(),
    })
    .select(maintenanceReportColumns)
    .single();

  if (error) {
    if (photoPath) await supabase.storage.from("maintenance-reports").remove([photoPath, thumbnailPath(photoPath)]);
    throw error;
  }
  return data;
};

export const createMaintenanceReportPhotoUrl = async (photoPath, expiresIn = 600, { thumbnail = false } = {}) => {
  const { signedUrl, error } = await createCachedStorageUrl({
    bucket: "maintenance-reports",
    path: photoPath,
    expiresIn,
    transform: thumbnail ? { width: 480, height: 320, resize: "contain", quality: 65 } : null,
  });
  if (error) throw error;
  return signedUrl;
};

export const updateMaintenanceReportStatus = async (reportId, status = "reviewed") => {
  if (!supabase || !reportId) throw new Error("Aviso de mantenimiento no disponible.");
  const { data, error } = await supabase
    .from("maintenance_reports")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("id", reportId)
    .select(maintenanceReportColumns)
    .single();
  if (error) throw error;
  return data;
};

export const invokeAdminUsers = async (body) => {
  if (!supabase) throw new Error("Supabase no está configurado.");
  const { data, error } = await supabase.functions.invoke("admin-users", { body });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data;
};

export const listDriverPeriodFinancials = async (periodStart) => {
  if (!supabase) return { data: [], error: null };
  return supabase
    .from("driver_period_financials")
    .select("id, driver_id, period_start, payroll, commission_adjustments, created_by, created_at, updated_at")
    .eq("period_start", periodStart)
    .order("driver_id");
};

export const upsertDriverPeriodFinancial = async ({ driverId, periodStart, payroll, createdBy, commissionAdjustments }) => {
  if (!supabase || !driverId || !periodStart || !createdBy) throw new Error("Faltan datos para guardar la nómina del periodo.");
  const { data, error } = await supabase
    .from("driver_period_financials")
    .upsert({ driver_id: driverId, period_start: periodStart, payroll: Math.max(0, Number(payroll) || 0), ...(commissionAdjustments !== undefined ? { commission_adjustments: commissionAdjustments } : {}), created_by: createdBy, updated_at: new Date().toISOString() }, { onConflict: "driver_id,period_start" })
    .select("id, driver_id, period_start, payroll, commission_adjustments, created_by, created_at, updated_at")
    .single();
  if (error) throw error;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("sobre-ruedas:driver-financials-changed", { detail: data }));
  return data;
};

export const listCommissionReports = async ({ periodStart = "" } = {}) => {
  if (!supabase) return { data: [], error: null };
  const queryFactory = () => {
    let query = supabase
      .from("commission_reports")
      .select("id, driver_id, vehicle_plate, period_start, period_end, driver_name, billing, commission_rate, commission_base, threshold_bonus, tips, tolls, total_benefit_month, payroll, total_to_collect, file_path, file_name, created_at, updated_at")
      .order("period_start", { ascending: false })
      .order("created_at", { ascending: false });
    if (periodStart) query = query.eq("period_start", periodStart);
    return query;
  };
  return fetchAllSupabaseRows(queryFactory);
};

export const listWeeklyBankDeposits = async (firstWeekStart, lastWeekStart) => {
  if (!supabase) return { data: [], error: null };
  return supabase.from("weekly_bank_deposits")
    .select("week_start, amount, vehicle_amounts")
    .gte("week_start", firstWeekStart)
    .lte("week_start", lastWeekStart)
    .order("week_start");
};

export const upsertWeeklyBankDeposit = async ({ weekStart, vehicleAmounts, createdBy }) => {
  if (!supabase || !weekStart || !createdBy) throw new Error("Faltan datos para guardar el ingreso bancario.");
  const { amount, vehicleAmounts: normalizedAmounts } = parseWeeklyBankAmounts(vehicleAmounts);
  const { data, error } = await supabase.from("weekly_bank_deposits")
    .upsert({ week_start: weekStart, amount, vehicle_amounts: normalizedAmounts, created_by: createdBy, updated_at: new Date().toISOString() }, { onConflict: "week_start" })
    .select("week_start, amount, vehicle_amounts")
    .single();
  if (error) throw error;
  return data;
};

export const uploadCommissionReport = async ({ report, pdfBlob, createdBy }) => {
  if (!supabase || !report?.driverId || !report?.periodStart || !pdfBlob || !createdBy) throw new Error("No se puede archivar el informe sin una sesión de administrador.");
  const path = `admin/${report.driverId}/${report.periodStart}.pdf`;
  const { error: uploadError } = await supabase.storage
    .from("commission-reports")
    .upload(path, pdfBlob, { contentType: "application/pdf", upsert: true });
  if (uploadError) throw uploadError;
  const { data, error } = await supabase
    .from("commission_reports")
    .upsert({
      driver_id: report.driverId,
      vehicle_plate: report.vehiclePlate,
      period_start: report.periodStart,
      period_end: report.periodEnd,
      driver_name: report.driverName,
      billing: report.calculation.monthlyBilling,
      commission_rate: report.calculation.commissionRate,
      commission_base: report.calculation.commissionBase,
      threshold_bonus: report.calculation.thresholdBonus,
      tips: report.calculation.tips,
      tolls: report.calculation.tolls,
      total_benefit_month: report.calculation.totalBenefitMonth,
      payroll: report.calculation.payroll,
      total_to_collect: report.calculation.totalToCollect,
      file_path: path,
      file_name: report.fileName,
      created_by: createdBy,
      updated_at: new Date().toISOString(),
    }, { onConflict: "driver_id,period_start" })
    .select("id, driver_id, vehicle_plate, period_start, period_end, driver_name, billing, commission_rate, commission_base, threshold_bonus, tips, tolls, total_benefit_month, payroll, total_to_collect, file_path, file_name, created_at, updated_at")
    .single();
  if (error) throw error;
  clearCachedStorageUrl({ bucket: "commission-reports", path });
  return data;
};

export const createCommissionReportDownloadUrl = async (filePath) => {
  if (!supabase || !filePath) throw new Error("Informe no disponible.");
  const { signedUrl, error } = await createCachedStorageUrl({ bucket: "commission-reports", path: filePath, expiresIn: 600 });
  if (error) throw error;
  return signedUrl;
};
