#!/usr/bin/env python3
import json
import sys
from pathlib import Path


def sign(input_path: str, output_path: str, certificate_path: str, key_path: str, export_id: str) -> None:
    from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
    from pyhanko.sign.signers import PdfSignatureMetadata, PdfSigner, SimpleSigner

    signer = SimpleSigner.load(key_file=key_path, cert_file=certificate_path)
    if signer is None:
        raise RuntimeError("Could not load the PDF signing key and certificate")
    metadata = PdfSignatureMetadata(field_name="SAQQurylysReport", reason=f"SAQ QURYLYS export ID: {export_id}")
    pdf_signer = PdfSigner(metadata, signer=signer)
    with open(input_path, "rb") as pdf_file, open(output_path, "wb") as output_file:
        pdf_signer.sign_pdf(IncrementalPdfFileWriter(pdf_file), output=output_file)
    if not Path(output_path).is_file() or Path(output_path).stat().st_size == 0:
        raise RuntimeError("pyHanko produced no signed PDF")


def verify(input_path: str, certificate_path: str) -> dict[str, object]:
    from pyhanko.keys import load_cert_from_pemder
    from pyhanko.pdf_utils.misc import PdfReadError
    from pyhanko.pdf_utils.reader import PdfFileReader
    from pyhanko.sign.validation import validate_pdf_signature
    from pyhanko.sign.validation.status import SignatureCoverageLevel
    from pyhanko_certvalidator import ValidationContext

    pinned_certificate = load_cert_from_pemder(certificate_path)
    try:
        with open(input_path, "rb") as pdf_file:
            signatures = PdfFileReader(pdf_file).embedded_signatures
            if len(signatures) != 1:
                return {"valid": False}
            signature = signatures[0]
            signer_certificate = signature.signer_cert
            if signer_certificate is None:
                return {"valid": False}
            status = validate_pdf_signature(
                signature,
                ValidationContext(trust_roots=[pinned_certificate], allow_fetching=False),
                skip_diff=False,
            )
            pinned = signer_certificate.dump() == pinned_certificate.dump()
            intact = status.intact is True
            crypto_valid = status.valid is True
            trusted = status.trust_problem_indic is None
            entire_file = status.coverage == SignatureCoverageLevel.ENTIRE_FILE
            return {"valid": bool(status.bottom_line and pinned and intact and crypto_valid and trusted and entire_file)}
    except (PdfReadError, ValueError):
        return {"valid": False}


def main() -> int:
    if len(sys.argv) < 2:
        return 2
    command = sys.argv[1]
    try:
        if command == "sign" and len(sys.argv) == 7:
            sign(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6])
            return 0
        if command == "verify" and len(sys.argv) == 4:
            print(json.dumps(verify(sys.argv[2], sys.argv[3]), separators=(",", ":")))
            return 0
    except Exception as error:
        print(f"PDF signature operation failed: {type(error).__name__}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
