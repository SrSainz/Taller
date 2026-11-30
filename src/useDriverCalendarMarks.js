import { useCallback, useEffect, useRef, useState } from "react";
import { supabase, fetchAllSupabaseRows } from "./supabase.js";

const legacyKey = "sobre-ruedas:driver-calendar-marks:v1";
const changedEvent = "sobre-ruedas:driver-calendar-marks-changed";

export default function useDriverCalendarMarks({ canEdit = false } = {}) {
  const [marks, setMarks] = useState({});
  const mounted = useRef(true);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    if (!supabase) return;
    const requestRevision = ++revision.current;
    const { data, error } = await fetchAllSupabaseRows(() => supabase.from("driver_calendar_marks").select("driver_id,mark_date,marked").order("driver_id").order("mark_date"));
    if (error) throw error;
    const next = {};
    for (const row of data ?? []) (next[row.driver_id] ??= {})[row.mark_date] = row.marked;
    if (mounted.current && requestRevision === revision.current) setMarks(next);
  }, []);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    const load = async () => {
      // Only administrators import old device marks. Existing server rows,
      // including removed marks, always take precedence over old caches.
      if (supabase && canEdit) {
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          const importedKey = legacyKey + ":imported:" + user.id;
          let legacy = {}, imported = false;
          try { imported = localStorage.getItem(importedKey) === "yes"; legacy = JSON.parse(localStorage.getItem(legacyKey) || "{}"); } catch { /* No valid legacy marks. */ }
          if (!imported && legacy && typeof legacy === "object") {
            const rows = Object.entries(legacy).flatMap(([driverId, dates]) => /^[0-9a-f-]{36}$/i.test(driverId) && dates && typeof dates === "object"
              ? Object.entries(dates).filter(([date, marked]) => marked && /^\d{4}-\d{2}-\d{2}$/.test(date)).map(([date]) => ({ driver_id: driverId, mark_date: date, marked: true, updated_by: user.id })) : []);
            for (let index = 0; index < rows.length; index += 100) {
              const { error } = await supabase.from("driver_calendar_marks").upsert(rows.slice(index, index + 100), { onConflict: "driver_id,mark_date", ignoreDuplicates: true });
              if (error) throw error;
            }
            try { localStorage.setItem(importedKey, "yes"); } catch { /* Server remains authoritative. */ }
          }
        }
      }
      if (active) await refresh();
    };
    const reload = () => { if (active && document.visibilityState !== "hidden") load().catch(() => {}); };
    reload();
    window.addEventListener("focus", reload);
    window.addEventListener(changedEvent, reload);
    document.addEventListener("visibilitychange", reload);
    const interval = window.setInterval(reload, 60000);
    const channel = supabase?.channel("calendar-marks-" + Math.random().toString(36).slice(2)).on("postgres_changes", { event: "*", schema: "public", table: "driver_calendar_marks" }, reload).subscribe();
    return () => {
      active = false; mounted.current = false;
      window.clearInterval(interval);
      window.removeEventListener("focus", reload);
      window.removeEventListener(changedEvent, reload);
      document.removeEventListener("visibilitychange", reload);
      if (channel) supabase.removeChannel(channel);
    };
  }, [canEdit, refresh]);
  const setMark = async (driverId, date, marked) => {
    if (!canEdit || !supabase) throw new Error("Solo el administrador puede modificar las marcas del calendario.");
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error("Vuelve a iniciar sesión.");
    const { data, error } = await supabase.from("driver_calendar_marks").upsert({ driver_id: driverId, mark_date: date, marked, updated_by: user.id, updated_at: new Date().toISOString() }, { onConflict: "driver_id,mark_date" }).select("driver_id,mark_date,marked").single();
    if (error) throw error;
    revision.current++;
    if (mounted.current) setMarks((current) => ({ ...current, [data.driver_id]: { ...current[data.driver_id], [data.mark_date]: data.marked } }));
    window.dispatchEvent(new Event(changedEvent));
  };
  return { isMarked: (driverId, date) => Boolean(marks[driverId]?.[date]), setMark };
}
