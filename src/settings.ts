// ---------------------------------------------------------------------------
// The shared settings surface: a native <dialog> with a left-rail of grouped
// tabs and one panel per section (mountSettingsDialog), plus the list-editing
// core those sections lean on (expandableRow, focusNewRow, dupGuard). The app
// supplies the sections; each holds its own state and reports the first invalid
// control so the Save gate can block + jump. Framework here, content in the app.
//
// Lifted from Patterpad's Project Settings (settings-list.ts + the inlined
// dialog logic in its renderer), with neutral class names. Styling ships as
// settings.css.
// ---------------------------------------------------------------------------

import { el } from "./dom.js";
import { iconNode } from "./icons.js";
import { tipWithKey } from "./keys.js";

// --- list-editing core --------------------------------------------------------

/** A compact list row: a single `.set-rowline` (inline controls) plus, when
 *  `details` are given, a disclosure that reveals a `.set-details` panel below,
 *  so a list scans like a table with secondary fields tucked away. `name` is
 *  what the row declares (a property's name, a field's), stamped on it as
 *  `data-name` so `revealRow` can land on it. */
export function expandableRow(opts: { line: HTMLElement[]; details?: HTMLElement[]; name?: string }): HTMLElement {
  const row = el("div", "set-row");
  if (opts.name !== undefined) row.dataset.name = opts.name;
  const line = el("div", "set-rowline");
  if (opts.details && opts.details.length) {
    const details = el("div", "set-details"); details.hidden = true;
    for (const d of opts.details) details.append(d);
    // The triangle is drawn by CSS off `.open` (a text glyph stays hairline-thin).
    const toggle = el("button", "set-expand"); toggle.type = "button";
    // `data-tip`, not `title`: this package ships a themed tooltip and nothing
    // else in it raises an OS rollover. A lone `title` here would be the one
    // place a host's chrome broke character, and on the platform's own delay.
    toggle.dataset.tip = "More"; toggle.setAttribute("aria-label", "More");
    toggle.setAttribute("aria-expanded", "false");
    toggle.addEventListener("click", () => {
      const open = details.hidden;
      details.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.classList.toggle("open", open);
    });
    line.append(toggle);
    opts.line.forEach((c) => line.append(c));
    row.append(line, details);
  } else {
    opts.line.forEach((c) => line.append(c));
    row.append(line);
  }
  return row;
}

/**
 * Land on one row of a list by the `name` it was built with: open its details
 * (an enum's values sit behind the disclosure, and they are usually what the
 * jump was for), bring it to the middle of its scroller, and light it for a
 * moment (`.set-row.landed` in settings.css). "Go to definition" in both apps
 * used to open the page a property is declared on and stop there, with the
 * declaration below the fold and nothing marking it (Storyletter, 2026-09-14).
 *
 * Returns false when no row carries the name, so a host whose page fills in
 * asynchronously can ask again on a later frame; asking again is the host's,
 * since only the host knows what opens on its own time. The row is matched by
 * reading the stamp rather than by an attribute selector, so a name needs no
 * escaping.
 */
export function revealRow(within: ParentNode, name: string): boolean {
  const row = [...within.querySelectorAll<HTMLElement>(".set-row")].find((r) => r.dataset.name === name);
  if (!row) return false;
  const toggle = row.querySelector<HTMLButtonElement>(".set-rowline > .set-expand");
  if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  row.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  // Restarted, so landing on the same row twice lights it twice.
  row.classList.remove("landed");
  void row.offsetWidth;
  row.classList.add("landed");
  row.addEventListener("animationend", () => row.classList.remove("landed"), { once: true });
  return true;
}

/**
 * `revealRow`, retried over the next frames until the row exists or the tries
 * run out: for a page that fills in on its own time after a navigation. Both
 * apps hand-rolled this as `landOn` with the same twelve tries
 * (ui-review-2026-09, finding 29). Resolves true when it landed, false when it
 * gave up, and giving up is quiet: a name no page shows as a row is not a fault.
 */
export function revealRowWhenReady(within: ParentNode, name: string, tries = 12): Promise<boolean> {
  return new Promise((resolve) => {
    const attempt = (left: number): void => {
      if (revealRow(within, name)) { resolve(true); return; }
      if (left <= 0) { resolve(false); return; }
      requestAnimationFrame(() => attempt(left - 1));
    };
    attempt(tries);
  });
}

/** After a "+ Add" re-renders a list, bring the new (last) row into view and
 *  focus its name input (`.set-name`, else the first input). */
export function focusNewRow(listEl: HTMLElement | null | undefined): void {
  const last = listEl?.lastElementChild;
  if (!(last instanceof HTMLElement)) return;
  last.scrollIntoView({ block: "nearest" });
  const name = last.querySelector<HTMLInputElement>("input.set-name") ?? last.querySelector<HTMLInputElement>("input");
  name?.focus();
}

export interface DupGuard {
  /** Forget the previous render's inputs (call at the top of render). */
  reset(): void;
  /** Register a name input; `key` returns the comparison string (default the
   *  input's value). Re-checks live on input. `also` = extra inputs that change the key. */
  track(input: HTMLInputElement, key?: () => string, also?: HTMLInputElement[]): void;
  /** Re-paint duplicates; true if any two non-blank keys collide. */
  check(): boolean;
  /** The first input currently flagged (after a fresh check), or null. */
  firstDuplicate(): HTMLInputElement | null;
}

const DUP_MESSAGE = "Another row already has this name.";

/** Case-insensitive duplicate-name detection: paints clashing inputs `.invalid`
 *  and lets a Save gate block + jump via `firstDuplicate()`. */
export function dupGuard(): DupGuard {
  const items: Array<{ input: HTMLInputElement; key: () => string }> = [];
  const check = (): boolean => {
    const counts = new Map<string, number>();
    for (const it of items) { const k = it.key().trim().toLowerCase(); if (k) counts.set(k, (counts.get(k) ?? 0) + 1); }
    let any = false;
    for (const it of items) {
      const k = it.key().trim().toLowerCase();
      const dup = !!k && (counts.get(k) ?? 0) > 1;
      it.input.classList.toggle("invalid", dup);
      // The reason rides `data-tip` (the themed rollover, and what the Save
      // gate's message channel reads), never `title`.
      if (dup) { it.input.dataset["tip"] = DUP_MESSAGE; any = true; }
      else if (it.input.dataset["tip"] === DUP_MESSAGE) delete it.input.dataset["tip"];
    }
    return any;
  };
  return {
    reset() { items.length = 0; },
    track(input, key = () => input.value, also) {
      items.push({ input, key });
      input.addEventListener("input", check);
      for (const a of also ?? []) a.addEventListener("input", check);
    },
    check,
    firstDuplicate() { check(); return items.find((it) => it.input.classList.contains("invalid"))?.input ?? null; },
  };
}

// --- the settings dialog ------------------------------------------------------

export interface SettingsSectionHandle {
  /** The first invalid control to jump to, blocking Save (e.g. a duplicate
   *  name). Return `{ el, message }` to say WHICH fault in the error line;
   *  a bare element says it through its own `data-tip` (the dup guard's, a
   *  property-name field's), and the line falls back to a generic sentence
   *  when it has neither. */
  firstInvalid?(): HTMLElement | { el: HTMLElement; message?: string } | null;
}

export interface SettingsSection {
  id: string;
  label: string;
  /** Optional left-rail group heading above this tab. */
  group?: string;
  /** Build the section body into `host`; called fresh on each open so it reads
   *  the current data. Return a handle (for the Save gate). */
  mount(host: HTMLElement): SettingsSectionHandle;
  /** Why this tab cannot be used right now, or null when it can. A reason
   *  renders the tab dimmed and inert with the reason as its rollover
   *  (Patterpad's Audio tab while the project is not voiced). Read on open
   *  and on `refreshTabs()`, so a control inside the dialog can flip it. */
  disabled?: () => string | null;
}

export interface SettingsDialogOptions {
  title: string;
  sections: SettingsSection[];
  /** Fired when Save is clicked and every section validates. The app reads its
   *  own section state and persists. May be async; the dialog stays open until
   *  it resolves, then closes.
   *
   *  Return `false` (or a Promise of it) when the save was REFUSED, a version
   *  control lock say, and the dialog stays open with the author's edits in it
   *  for another try; saying why is the app's (a toast, usually). A throw, or a
   *  rejected Promise, is treated the same way rather than surfacing as an
   *  unhandled rejection. Anything else closes the dialog, as it always has. */
  onSave: () => void | boolean | Promise<void | boolean>;
}

export interface SettingsDialog {
  /** Open (optionally on a given tab id). Sections re-mount from current data. */
  open(tabId?: string): void;
  /** Re-read every section's `disabled()`; a tab that has just become
   *  disabled while showing hands over to the first usable one. */
  refreshTabs(): void;
  destroy(): void;
}

/** Build a settings dialog. The frame owns the modal, the tab rail, save-on-Save
 *  (with a validation gate), and Cancel; the sections own their content + state. */
export function mountSettingsDialog(opts: SettingsDialogOptions): SettingsDialog {
  const dialog = el("dialog", "settings-dialog");
  const form = el("form", "settings-form"); form.method = "dialog";
  const tabs = el("nav", "settings-tabs");
  const panels = el("div", "settings-panels");
  const error = el("p", "settings-error"); error.hidden = true;
  const cancel = el("button", "settings-cancel", "Cancel"); cancel.type = "button"; cancel.value = "cancel";
  const save = el("button", "settings-save primary", "Save"); save.value = "save";
  // The x in the corner, as every dialog on the frame has (dialog.ts): Cancel by another name.
  const closeButton = el("button", { className: "settings-close", tip: tipWithKey("Close", "Escape"), onClick: () => dialog.close("cancel") }, iconNode("close"));
  closeButton.type = "button";

  const panelFor = new Map<string, HTMLElement>();
  const tabFor = new Map<string, HTMLButtonElement>();
  const handles = new Map<string, SettingsSectionHandle>();
  let active = opts.sections[0]?.id ?? "";

  let lastGroup: string | undefined;
  for (const s of opts.sections) {
    if (s.group && s.group !== lastGroup) { tabs.append(el("div", "settings-group", s.group)); lastGroup = s.group; }
    const tab = el("button", "settings-tab", s.label); tab.type = "button"; tab.dataset["tab"] = s.id;
    // A disabled tab is inert by class, not by the `disabled` attribute: a
    // disabled button swallows the pointer, and the reason has to be readable
    // on hover.
    tab.addEventListener("click", () => { if (!tab.classList.contains("is-disabled")) showTab(s.id); });
    tabs.append(tab); tabFor.set(s.id, tab);
    const panel = el("section", "settings-panel"); panel.dataset["panel"] = s.id; panel.hidden = true;
    panels.append(panel); panelFor.set(s.id, panel);
  }

  function showTab(id: string): void {
    active = id;
    for (const [sid, t] of tabFor) t.classList.toggle("active", sid === id);
    for (const [sid, p] of panelFor) p.hidden = sid !== id;
  }

  const usable = (s: SettingsSection): boolean => !tabFor.get(s.id)?.classList.contains("is-disabled");
  function refreshTabs(): void {
    for (const s of opts.sections) {
      const tab = tabFor.get(s.id)!;
      const reason = s.disabled?.() ?? null;
      tab.classList.toggle("is-disabled", reason !== null);
      if (reason !== null) { tab.dataset["tip"] = reason; tab.setAttribute("aria-disabled", "true"); }
      else { delete tab.dataset["tip"]; tab.removeAttribute("aria-disabled"); }
    }
    if (!opts.sections.some((s) => s.id === active && usable(s))) {
      const first = opts.sections.find(usable);
      if (first) showTab(first.id);
    }
  }

  form.append(
    el("h2", "settings-title", opts.title),
    el("div", "settings-body", tabs, panels),
    el("div", "settings-actions", error, cancel, save),
    closeButton,
  );
  dialog.append(form);
  document.body.append(dialog);

  // Enter should not submit while editing a field; only the Save button does.
  form.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.target as HTMLElement)?.tagName === "INPUT") e.preventDefault();
  });

  cancel.addEventListener("click", () => dialog.close("cancel"));
  save.addEventListener("click", (e) => {
    e.preventDefault();
    error.hidden = true;
    for (const s of opts.sections) {
      const found = handles.get(s.id)?.firstInvalid?.();
      if (!found) continue;
      const bad = found instanceof HTMLElement ? found : found.el;
      const message = (found instanceof HTMLElement ? undefined : found.message) ?? bad.dataset["tip"];
      showTab(s.id);
      bad.focus();
      // The field's own rollover says which fault it is, so the line repeats it
      // rather than inventing a summary; the generic sentence is the fallback.
      error.textContent = message || "Fix the highlighted fields first.";
      error.hidden = false;
      return;
    }
    // The dialog closes only on a save that went through. It used to close
    // whatever happened, so a save refused under a lock took the author's edits
    // away with it. Save is off while one is in flight, so a second click
    // cannot start a second save.
    save.disabled = true;
    void (async () => {
      let saved: unknown;
      try { saved = await opts.onSave(); } catch (err) { saved = false; console.error("Settings save failed:", err); }
      save.disabled = false;
      if (saved !== false) dialog.close("save");
    })();
  });

  return {
    open(tabId) {
      handles.clear();
      for (const s of opts.sections) {
        const panel = panelFor.get(s.id)!;
        panel.replaceChildren();
        handles.set(s.id, s.mount(panel));
      }
      error.hidden = true;
      showTab(tabId ?? active ?? opts.sections[0]?.id ?? "");
      refreshTabs();   // a disabled tab asked for by id hands over to the first usable one
      dialog.showModal();
    },
    refreshTabs,
    destroy() { dialog.remove(); },
  };
}
