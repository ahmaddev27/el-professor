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
