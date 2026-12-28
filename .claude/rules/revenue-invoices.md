---
paths:
  - "src/utils/incomeExport/**"
  - "src/utils/periodExport/**"
  - "src/utils/incomeExportLabelKeys*.ts"
  - "src/components/incomeExport/**"
  - "src/components/periodExport/**"
  - "src/lib/incomeInvoiceClient*.ts"
  - "supabase/migrations/*income_invoice*.sql"
  - "tests/rls/income-invoic*.sql"
---

# The Uber income export (Umsatzübersicht)

- **Nothing is issued, numbered or stored any more** (owner, 26.12.2026). The button "Export für den Steuerberater" on Umsätze opens one dialog (period: week, month or from-to; weekly or single split; a preview table; PDF and Excel). It calls `income_invoice_preview` and no other RPC (`src/lib/incomeInvoiceClient.ts`, preview only). Code: `src/utils/incomeExport/`, `src/components/incomeExport/`; the frame shared with the Kassenbuch export is `src/utils/periodExport/` and `src/components/periodExport/`. A document that fits one page uses it (owner, 27.12.2026; `pageFit.ts` decides, `pdfFrame.ts` measures): the largest type of 1.25 down to 1.05 that cuts no header word and wraps no cell or note onto more lines than at full size, then rows up to 6 mm taller, then the room left split equally above and below the table; the title, the period, the letterhead and the footer keep their size, and a document of two pages or more is drawn exactly as before. The Umsatzübersicht keeps `'right'` for its amounts.
- **The database keeps everything of the issuing design**: the three `income_invoice*` tables, `income_invoice_issue|cancel|start_number` and the kit files stay, and `backup.ts` still lists the tables. No browser code calls the writers. Dropping them is a migration of its own and the owner's decision.
- **Only two things block a download:** an invalid range (incomplete, reversed, more than 366 days, no completed day) and a period with no Uber row. Everything else (a booking cut by the period, the correction window, a history rebuild, days without Uber, hand-typed rows, an incomplete letterhead) is a hint on screen.
- **A running week or month can be chosen and ends at the last completed operating day** (`completedDay` in `period.ts`, the twin of `v_completed` in the preview function: Berlin time minus 4 h, minus one day). The printed period, the preview call and the file name state that day.
- **A start after the last completed day has nothing to export, and the RPC refuses it** (the same rule as the running week: nothing in the future is printed).
- **A booking the period cuts through is named, never summed**: `Nicht enthalten: Buchung vom DD.MM.YYYY bis DD.MM.YYYY, sie reicht über den Zeitraum hinaus.` on screen, in the PDF and in the workbook.
- **Columns, in integer cents:** Bar = Σbargeld; überwiesen = Σumsatz + Σaktionen − Σbargeld; Trinkgeld; Überweisungssumme = überwiesen + Trinkgeld; "Gesamtbetrag ohne Trinkgeld (Versteuert)" = Σumsatz + Σaktionen. The six headers are the owner's words. The sums are formed once, in the database; the browser never sums raw income rows (`columns.ts` derives from the segment's four figures).
- **The document is called Umsatzübersicht** and carries no number, no issue date, no 04:00 note and no line under the period. File name `Umsatzuebersicht_<Firma>_<von>_<bis>.pdf|.xlsx`.
- **German in every UI language and the company's brand only.** No El-Professor mark in text, metadata or file name (tests fail on it). Text Helvetica cannot draw (Arabic, ş) is drawn as a picture by `periodExport/textPicture.ts`.
- **The Excel is the same document** (`excel.ts` through the export service's house style): `deploy/export-service/tests/fixtures/income_export.json` pins the browser's payload for the pytest.
- **Permission** is `useCompanyScope().can('income', 'view')`; a support session may export.
