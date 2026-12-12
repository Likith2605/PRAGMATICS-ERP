# Drawing triage

Source folder: `E:\Pragmatics1\drawings`
PDF files scanned: 6 of 6 selected (102 found in folder)
Run status: complete
Parallel OCR workers: 1
Maximum pages per PDF: 1

OCR candidate counts use the unchanged detector and count regex-classified OCR candidates before final cross-source deduplication. Final-detection confidence uses raw Tesseract confidence carried through a sidecar provenance list; the previous metric compared the post-classification ranking score and returned zero because source metadata was dropped during grouping. A separate raw-candidate distribution is reported below. <80 is the low-confidence threshold.

“Looks scanned” is a conservative signal: at least one processed page has an image-paint operator and no selectable text items. It does not claim that every image-only page is a scan.

Text item counts include non-empty PDF text items in processed pages. The zero-candidate reason describes why the PDF text layer contributed no dimension-like candidates; “other” includes pages with no text layer.

| File | Pages (PDF) | Pages processed | Text layer | Looks scanned | Text items | Items with digits | Garbled text | Text detections | OCR candidates | Low confidence (<80) | OCR confidence min | median | <80 | <60 | Missing OCR confidence | Zero-candidate reason | Runtime (s) | Warnings | Errors | Status |
|---|---:|---:|:---:|:---:|---:|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---|---|---|
| NA91CA # 2.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 66 | 3 (100.0%) | 0.0 | 30.0 | 3 (100.0%) | 2 (66.7%) | 0 | no dimension-like text | 31.16 | - | - | complete |
| NA91CD # 2.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 70 | 5 (100.0%) | 30.0 | 64.0 | 5 (100.0%) | 2 (40.0%) | 0 | no dimension-like text | 15.85 | - | - | complete |
| NA91DR_ANGLE BLOCK SET_A17-.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 48 | 2 (100.0%) | 12.0 | 40.0 | 2 (100.0%) | 1 (50.0%) | 0 | no dimension-like text | 16.13 | - | - | complete |
| NA91KH.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 46 | 6 (75.0%) | 2.0 | 69.5 | 6 (75.0%) | 3 (37.5%) | 0 | no dimension-like text | 11.31 | - | - | complete |
| NA91KJ.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 41 | 3 (37.5%) | 40.0 | 92.5 | 3 (37.5%) | 3 (37.5%) | 0 | no dimension-like text | 13.81 | - | - | complete |
| NA91KN.pdf | 1 | 1 | yes | no | 1 | 0 | no | 0 | 59 | 4 (57.1%) | 0.0 | 74.0 | 4 (57.1%) | 2 (28.6%) | 0 | no dimension-like text | 14.27 | - | - | complete |

Totals for checkpointed PDFs: 6 of 6 pages processed; 0 text-layer candidates; 330 OCR candidates; 23 of 33 final OCR detections below 80; 102.53 seconds of per-PDF runtime.
Final OCR detection confidence: n=33, min=0.0, median=68.0, below 80=23 (69.7%), below 60=13 (39.4%), missing=0.
Raw OCR candidate confidence: n=330, min=0.0, median=63.0, below 80=214 (64.8%), below 60=153 (46.4%), missing=0.
