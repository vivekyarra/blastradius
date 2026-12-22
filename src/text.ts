/** Remove whole terminal colour and cursor sequences, not just the invisible ESC byte. */
export const stripColours = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');

/** Printable single-line text for reports. */
export const plainText = (text: string) => stripColours(text).replace(/[\u0000-\u001f\u007f]/g, ' ');
