"""Extract already-fetched HTML with Trafilatura; never perform network requests."""
import json
import sys

import trafilatura
from trafilatura.xml import xmltotxt


def main():
    document = trafilatura.bare_extraction(
        sys.stdin.buffer.read().decode("utf-8"), url=sys.argv[1], output_format="xml",
        with_metadata=True, favor_recall=True, include_comments=False, include_tables=True,
        include_links=True, include_images=True,
        date_extraction_params={"extensive_search": False, "original_date": True},
    )
    if document is None:
        print(json.dumps({"version": trafilatura.__version__, "metadata": {}, "blocks": []}))
        return
    # filedate is the processing date, not a source publication date.
    metadata = {key: value for key, value in document.as_dict().items()
                if key not in {"filedate", "text", "raw_text", "comments", "fingerprint", "id"}
                and value is not None and isinstance(value, (str, int, float, bool))}
    blocks = []
    if document.body is not None:
        tree = document.body.getroottree()
        # Trafilatura may return a leaf main/body whose content is root text, not a child.
        if document.body.text and document.body.text.strip():
            blocks.append({"text": document.body.text.strip(), "tag": document.body.tag,
                           "locator": tree.getpath(document.body) + "/text()[1]"})
        for node in document.body:
            text = xmltotxt(node, include_formatting=False).strip()
            if text:
                blocks.append({"text": text, "tag": node.tag, "locator": tree.getpath(node)})
    print(json.dumps({"version": trafilatura.__version__, "metadata": metadata, "blocks": blocks}, ensure_ascii=False))


if __name__ == "__main__":
    main()
