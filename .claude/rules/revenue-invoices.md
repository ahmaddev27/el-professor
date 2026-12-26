---
paths:
  - "src/utils/incomeInvoice/**"
  - "src/utils/periodExport/**"
  - "src/utils/incomeInvoiceLabelKeys*.ts"
  - "src/components/incomeInvoice/**"
  - "src/components/periodExport/**"
  - "src/components/incomeExport/**"
  - "src/lib/incomeInvoiceClient*.ts"
  - "supabase/migrations/*income_invoice*.sql"
  - "tests/rls/income-invoic*.sql"
---

# The Uber revenue invoice

- **Umsatzrechnungen are a company's own numbered summary of its Uber income, and an issued row never changes** (owner, 23.12.2026; `20261224130000`, `20261224140000`, kit `tests/rls/income-invoices.sql` and `income-invoicing-two-sessions.sql`; code `src/utils/incomeInvoice/`, `src/components/incomeInvoice/`). Rules easy to undo:
  - **Columns, in integer cents:** Bar = Σbargeld; überwiesen = Σumsatz + Σaktionen − Σbargeld; Trinkgeld; Überweisungssumme = überwiesen + Trinkgeld; "Gesamtbetrag ohne Trinkgeld (Versteuert)" = Σumsatz + Σaktionen. The headers are the owner's words.
  - **The sums are formed once, in `income_invoice_preview`** (SECURITY INVOKER, one jsonb answer, names no `app_private` object). `income_invoice_issue` calls it again under the company's lock and refuses `figures_changed` when it no longer matches what was confirmed. The browser never sums raw income rows.
  - **Only `source = 'uber'` rows count.** Hand-typed rows are reported and never added. A multi-day row cut by the period or a segment edge refuses the issue. A period is issuable from the eighth day after its last day (`CORRECTION_DAYS`, the morning pull's window plus one), and not while the history rebuild still has to write or re-ask a week up to the period's end (read per week, never from `applied_through`; a held week only warns).
  - **Numbers are gapless and never reused.** One counter per company, advanced in the issuing transaction; a cancelled row keeps its number. The start number is an administrator's and is fixed once an invoice exists. `request_id` makes a repeat a replay only while the document has a live row; a wholly cancelled one answers `request_cancelled` and the screen asks again under a new id.
  - **The three writers refuse every platform context first** (42501, `platform_session_not_allowed`), as the Gehaltsquittung functions do. Issue asks `current_role_permits('income', true)`; cancel and start number ask `is_company_admin()`. Client roles hold SELECT only on the three tables, and they are in the backup.
  - **The letterhead is snapshotted at issue**: legal name, else the settings name unless it is the column default 'Y&A Mobility' (another customer's name), else `companies.name`. The logo is stored as a path, so a re-print shows the file that is there now.
  - **Four things are not printed, by the owner's decision of 26.12.2026; do not bring them back** (PDF and Excel alike): the line under the period (`( Die Rechnung wurde laut dem Dashboard erstellt )`), the last column `Rechnungsnummer`, the footnote about the 04:00 to 04:00 day, and `Erstellt am …` in the footer. Six columns, the last an amount (right-aligned; kind `money` in the workbook). **A cancelled row says so behind its period** in the first cell (`… (storniert)`, `cancelledPeriod`), still out of the sum. The number and the issue date stay in the database, on the screen's list and (the number) in the file name; the PDF's creation date stays the issue date. The document is drawn from the stored snapshot at every download, so an earlier invoice shows the new look at its next download.
  - **The PDF is German in every language and carries the company's brand only.** No El-Professor mark in text, metadata or file name (a test fails on it).
  - **The Excel is the same document** (`excelPayload.ts`, the export service's house style): figures, rows, number and letterhead come from `buildIncomeInvoiceDocument`, never a second reading. `deploy/export-service/tests/fixtures/income_invoice.json` pins the browser's payload for the pytest.
  - **Open:** real invoices on production wait on the owner's decisions on title and correction window, and on the Steuerberater. § 14 Abs. 4 UStG counts the number and the issue date among the details of an invoice; the owner has been told, and whether his Steuerberater accepts the document without them is open. The number's format no longer concerns the document.
