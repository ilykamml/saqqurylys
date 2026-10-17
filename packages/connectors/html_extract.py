"""Extract already-fetched HTML with Trafilatura; never perform network requests."""
import json
import sys

import trafilatura
from trafilatura.settings import MANUALLY_CLEANED, MANUALLY_STRIPPED
from trafilatura.xml import xmltotxt

# Trafilatura exposes these cleaning lists for customization. A visible inline
# date is content, not boilerplate: strip its wrapper rather than its text.
# Metadata extraction still sees the original <time datetime="..."> element.
MANUALLY_CLEANED.remove("time")
MANUALLY_STRIPPED.append("time")


def main():
    tree = trafilatura.load_html(sys.stdin.buffer.read().decode("utf-8"))
    if tree is not None:
        # Decorative punctuation must not outrank a short factual card as prose.
        # Remove only non-content leaves; drop_tree preserves their following text.
        for node in list(tree.iter()):
            if (isinstance(node.tag, str) and node.getparent() is not None
                    and len(node) == 0 and node.text and node.text.strip()
                    and not any(char.isalnum() for char in node.text)):
                node.drop_tree()
    document = trafilatura.bare_extraction(
        tree, url=sys.argv[1], output_format="xml",
        with_metadata=True, favor_recall=True, include_comments=False, include_tables=True,
        # Images have a separate inventory; their URLs are not article prose.
        include_links=True, include_images=False,
        # Prune before every extraction stage, including short-page baseline rescue:
        # forms/footers are ancillary, not article text. Metadata is read before
        # this pruning; acquired bytes and the independent link inventory are untouched.
        prune_xpath="//form | //footer | //script | //style | //noscript | //template | //svg | //*[@hidden or @aria-hidden='true']",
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
