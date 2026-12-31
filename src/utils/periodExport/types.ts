/** Shapes both period exports (income, Kassenbuch) share. Dates are `YYYY-MM-DD`, both ends counted. */
export interface DateRange {
  start: string;
  end: string;
}

/** The company block of a document. A part that is not stored is `null` and not printed. */
export interface Letterhead {
  name: string;
  streetLine: string | null;
  cityLine: string | null;
  email: string | null;
  vatId: string | null;
  logoPath: string | null;
}

/** A drawn PDF, before anything is done with it: downloaded, or attached to a mail. */
export interface PdfFile {
  blob: Blob;
  fileName: string;
  /** A logo was set but could not be loaded; the file was drawn without it. */
  logoMissing: boolean;
}
