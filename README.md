# Mirage Lens

A phone web app (PWA) that runs [Cactus Mirage](https://huggingface.co/Cactus-Compute/mirage), a 51M-parameter, 22 MB vision model, entirely on-device in Safari or Chrome using the official Cactus WebAssembly engine (v4.2.2). Images never leave the device.

- **Scene mode:** camera or photo, then a description, object boxes and masks, text, relations and reasoning. "Ask a question" scores your own choices with Mirage's form head.
- **Document mode:** OCR lines in reading order, document type (keyword rules plus Mirage's choice), and key fields for invoices, PAN, Aadhaar (always masked), cheques, GST certificates and bank statements, with GSTIN checksum, PAN structure, IFSC and Verhoeff checks. Export as JSON.

The model (`mirage.cact`, about 21.6 MB, SHA-256 verified) downloads once from a pinned Hugging Face revision, falling back to `models/mirage.cact` here, and is cached so the app works offline afterwards.

Limits: OCR reads Latin script only. All outputs are model predictions and need checking.

Licences: the engine (`engine/`) and model are Apache-2.0, © Cactus Compute. See `engine/LICENSE`.
