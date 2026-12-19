"use client";

/** A checkbox that ticks or clears every checkbox with a name inside a form. */
export function SelectAll({ formId, name }: { formId: string; name: string }) {
  return (
    <input
      type="checkbox"
      aria-label="Select all"
      onChange={(event) => {
        // box.form also counts a checkbox that sits outside the form and points to it with the form attribute.
        document.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`).forEach((box) => {
          if (box.form?.id === formId) box.checked = event.target.checked;
        });
      }}
    />
  );
}
