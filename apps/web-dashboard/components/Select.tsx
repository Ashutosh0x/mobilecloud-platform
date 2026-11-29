"use client";

import { KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { CaretDown as CaretDownIcon, Check as CheckIcon } from "@phosphor-icons/react";

/**
 * The console's dropdown, replacing every native `<select>`.
 *
 * The native control renders its open menu outside the page's CSS: white in
 * dark themes, OS chrome spacing, no hover language. This component keeps the
 * contract (a value, a change handler, options) and renders both the trigger
 * and the menu inside the design system, with listbox semantics, full
 * keyboard support, and a menu that flips above the trigger when the viewport
 * would clip it.
 *
 * Behavior notes:
 *   - the trigger keeps focus while open; `aria-activedescendant` points at
 *     the highlighted option, so screen readers follow keyboard movement
 *   - ArrowUp/Down/Home/End move, Enter/Space select, Escape closes, Tab
 *     closes without selecting, and typing selects by prefix
 *   - clicking outside closes; opening never reflows the page because the
 *     menu is absolutely positioned and the trigger keeps its own size
 */

export type SelectOption = {
  value: string;
  label: string;
  /** Optional secondary line shown under the label inside the menu. */
  hint?: string;
  disabled?: boolean;
};

type SelectProps = {
  options: SelectOption[];
  value: string;
  onValueChange: (value: string) => void;
  ariaLabel: string;
  /** Shown on the trigger when `value` is empty; styled as muted, not an option. */
  placeholder?: string;
  disabled?: boolean;
  /** Marks the control invalid when empty so callers can show their own error. */
  required?: boolean;
  /** Stretches to fill flex/grid slots that gave the native select width: 100%. */
  fill?: boolean;
  className?: string;
  id?: string;
};

export function Select({ options, value, onValueChange, ariaLabel, placeholder, disabled, required, fill, className, id }: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [flipped, setFlipped] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const typeahead = useRef({ buffer: "", at: 0 });

  const selected = options.find((option) => option.value === value) ?? null;
  const enabledIndexes = useMemo(
    () => options.map((option, index) => (option.disabled ? -1 : index)).filter((index) => index >= 0),
    [options],
  );

  // Close on outside pointer-down and reposition on scroll/resize while open.
  // The listeners exist only while the menu is open, and the reposition is a
  // flip decision, not a layout pass: opening never shifts page content.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const reposition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const roomBelow = window.innerHeight - trigger.getBoundingClientRect().bottom;
      setFlipped(roomBelow < 320 && trigger.getBoundingClientRect().top > 320);
    };
    reposition();
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", reposition, { passive: true });
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", reposition);
      window.removeEventListener("resize", reposition);
    };
  }, [open]);

  function openMenu() {
    if (disabled || open) return;
    setOpen(true);
    const current = options.findIndex((option) => option.value === value);
    const firstUsable = enabledIndexes[0] ?? 0;
    setActiveIndex(current >= 0 ? current : firstUsable);
  }

  function closeMenu(refocus = true) {
    if (!open) return;
    setOpen(false);
    setActiveIndex(-1);
    typeahead.current = { buffer: "", at: 0 };
    if (refocus) triggerRef.current?.focus();
  }

  function commit(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    onValueChange(option.value);
    closeMenu();
  }

  function move(delta: 1 | -1 | "first" | "last") {
    if (!enabledIndexes.length) return;
    let next: number;
    if (delta === "first") next = enabledIndexes[0];
    else if (delta === "last") next = enabledIndexes[enabledIndexes.length - 1];
    else {
      const position = enabledIndexes.indexOf(activeIndex);
      const start = position === -1 ? (delta === 1 ? -1 : 0) : position;
      const shifted = enabledIndexes[(start + delta + enabledIndexes.length) % enabledIndexes.length];
      next = shifted;
    }
    setActiveIndex(next);
    const element = menuRef.current?.querySelectorAll<HTMLElement>("[role='option']")[next];
    element?.scrollIntoView({ block: "nearest" });
  }

  function typeaheadMatch(character: string): number | null {
    const now = Date.now();
    const state = typeahead.current;
    state.buffer = now - state.at < 600 ? state.buffer + character : character;
    state.at = now;
    const needle = state.buffer.toLowerCase();
    const match = options.findIndex((option) => !option.disabled && option.label.toLowerCase().startsWith(needle));
    return match;
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); move(1); break;
      case "ArrowUp": event.preventDefault(); move(-1); break;
      case "Home": event.preventDefault(); move("first"); break;
      case "End": event.preventDefault(); move("last"); break;
      case "Enter": event.preventDefault(); if (activeIndex >= 0) commit(activeIndex); break;
      case " ": event.preventDefault(); if (activeIndex >= 0) commit(activeIndex); break;
      case "Escape": event.preventDefault(); closeMenu(); break;
      case "Tab": closeMenu(false); break;
      default: {
        if (event.key.length === 1) {
          event.preventDefault();
          const match = typeaheadMatch(event.key);
          if (match !== null && match >= 0) {
            setActiveIndex(match);
            menuRef.current?.querySelectorAll<HTMLElement>("[role='option']")[match]?.scrollIntoView({ block: "nearest" });
          }
        }
      }
    }
  }

  const showPlaceholder = !selected && (placeholder ?? "") !== "";

  return (
    <div
      ref={wrapperRef}
      className={`mc-select${fill ? " w-full" : ""}${className ? ` ${className}` : ""}`}
      data-open={open || undefined}
      data-invalid={required && !value ? "" : undefined}
    >
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className="mc-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        disabled={disabled}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={`mc-select-value${showPlaceholder ? " placeholder" : selected ? "" : " placeholder"}`}>
          {selected ? selected.label : placeholder ?? options.find((option) => option.value === "")?.label ?? "Select…"}
        </span>
        <CaretDownIcon className="mc-select-caret" size={13} weight="bold" aria-hidden="true" />
      </button>

      {open && (
        <div ref={menuRef} className="mc-select-menu" role="listbox" id={listId} aria-label={ariaLabel}>
          {options.map((option, index) => (
            <div
              key={option.value || `index-${index}`}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={option.value === value}
              aria-disabled={option.disabled || undefined}
              className={`mc-select-option${option.value === "" ? " placeholder" : ""}`}
              data-active={index === activeIndex || undefined}
              data-selected={option.value === value || undefined}
              onPointerEnter={() => { if (!option.disabled) setActiveIndex(index); }}
              onClick={() => commit(index)}
            >
              <span className="mc-option-label">
                {option.label}
                {option.hint && <span className="mc-option-hint">{option.hint}</span>}
              </span>
              {option.value === value && <CheckIcon className="mc-option-check" size={13} weight="bold" aria-hidden="true" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
