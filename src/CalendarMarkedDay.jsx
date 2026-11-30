import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export default function CalendarMarkedDay({ driverId, date, marked, canEdit = false, onMarkChange, children, ...props }) {
  const press = useRef(null);
  const suppressClick = useRef(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancel = () => { if (press.current) window.clearTimeout(press.current.timer); press.current = null; };
  useEffect(() => () => { if (press.current) window.clearTimeout(press.current.timer); }, []);
  useEffect(() => {
    if (!confirmRemoval) return undefined;
    const close = (event) => { if (event.key === "Escape" && !busy) setConfirmRemoval(false); };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [confirmRemoval, busy]);
  const save = async (value) => {
    if (!canEdit || busy) return;
    setBusy(true);
    try { await onMarkChange(driverId, date, value); setConfirmRemoval(false); }
    catch (error) { window.alert(`No se ha podido guardar la marca: ${error.message}`); }
    finally { setBusy(false); }
  };
  const activate = () => { if (marked) setConfirmRemoval(true); else save(true); };
  return <>
    <button {...props} title={canEdit ? "Mantén pulsado para fijar o quitar la marca amarilla. Teclado: Mayús + Intro." : props.title}
      onPointerDown={canEdit ? (event) => {
        cancel(); suppressClick.current = false;
        if (event.button !== 0 || busy) return;
        press.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => { suppressClick.current = true; activate(); press.current = null; }, 750) };
      } : undefined}
      onPointerMove={canEdit ? (event) => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) cancel(); } : undefined}
      onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
      onClickCapture={(event) => { if (suppressClick.current) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
      onContextMenu={canEdit ? (event) => event.preventDefault() : undefined}
      onKeyDown={canEdit ? (event) => { if (event.shiftKey && event.key === "Enter") { event.preventDefault(); activate(); } } : undefined}
    >{children}</button>
    {confirmRemoval && canEdit && createPortal(<div className="calendar-mark-confirm-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) setConfirmRemoval(false); }}><section role="dialog" aria-modal="true" aria-label="Quitar marca amarilla" className="calendar-mark-confirm"><h2>Día {date.split("-").reverse().join("/")}</h2><p>¿Quieres quitar la marca amarilla de este día?</p><div><button type="button" disabled={busy} onClick={() => setConfirmRemoval(false)}>Cancelar</button><button type="button" autoFocus disabled={busy} onClick={() => save(false)}>{busy ? "Guardando…" : "Quitar"}</button></div></section></div>, document.body)}
  </>;
}
