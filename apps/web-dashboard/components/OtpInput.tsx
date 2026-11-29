"use client";

import { useRef, type ClipboardEvent, type KeyboardEvent } from "react";

/**
 * The six-box verification code entry.
 *
 * One keyboard focus walks six boxes: typing advances, backspace retreats
 * and clears, paste splits a copied code across every box, and arrow keys
 * move the caret like any other text field. The parent receives one string,
 * not six.
 */

export function OtpInput({
  value,
  onChange,
  onComplete,
  disabled,
  autoFocus = true,
}: {
  value: string;
  onChange: (next: string) => void;
  /** Fired once, when the sixth digit lands on an otherwise complete code. */
  onComplete?: (code: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length: 6 }, (_, index) => value.charAt(index) ?? "");

  function focusSlot(index: number) {
    const target = Math.max(0, Math.min(5, index));
    inputs.current[target]?.focus();
    inputs.current[target]?.select();
  }

  function setDigits(next: string, caret: number) {
    const clean = next.replace(/\D/g, "").slice(0, 6);
    onChange(clean);
    if (clean.length === 6 && clean !== value && onComplete) onComplete(clean);
    else focusSlot(caret);
  }

  function onKeyDown(index: number) {
    return (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        focusSlot(index - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        focusSlot(index + 1);
      } else if (event.key === "Backspace") {
        event.preventDefault();
        if (digits[index]) {
          setDigits(value.slice(0, index) + value.slice(index + 1), index);
        } else {
          focusSlot(index - 1);
        }
      }
    };
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (pasted) setDigits(pasted, Math.min(pasted.length, 5));
  }

  return (
    <div className="otp-row" role="group" aria-label="Six digit verification code">
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(element) => {
            inputs.current[index] = element;
          }}
          className="otp-box"
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={`Digit ${index + 1} of 6`}
          value={digit}
          disabled={disabled}
          autoFocus={autoFocus && index === 0}
          maxLength={1}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            const typed = event.currentTarget.value.replace(/\D/g, "");
            if (!typed) return;
            // A fast typist may paste or type two digits into one box before
            // the state round-trip; accept everything and redistribute.
            const merged = value.slice(0, index) + typed + value.slice(index + typed.length);
            setDigits(merged, index + typed.length);
          }}
          onKeyDown={onKeyDown(index)}
          onPaste={onPaste}
        />
      ))}
    </div>
  );
}
