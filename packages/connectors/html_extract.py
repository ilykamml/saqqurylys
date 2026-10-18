"""Extract already-fetched HTML with Trafilatura; never perform network requests."""
import json
import re
import sys

import trafilatura
from lxml.html import HTMLParser, fromstring
from trafilatura.settings import MANUALLY_CLEANED, MANUALLY_STRIPPED
from trafilatura.xml import xmltotxt

# Trafilatura exposes these cleaning lists for customization. A visible inline
# date is content, not boilerplate: strip its wrapper rather than its text.
# Metadata extraction still sees the original <time datetime="..."> element.
MANUALLY_CLEANED.remove("time")
MANUALLY_STRIPPED.append("time")


def readable_blocks(body):
    """Split sole baseline text; otherwise preserve library block boundaries."""
    if body is None:
        return []
    tree = body.getroottree()
    blocks = []
    # Baseline rescue can return one text-only paragraph, with library-generated
    # newlines instead of XML boundaries. Preserve those runs, without inventing
    # heading/list roles or re-reading the source DOM. This cannot recover the
    # original semantic grouping. This shape is indistinguishable from a sole
    # multiline plain paragraph; paragraphs with inline XML remain intact.
    if (len(body) == 1 and body[0].tag == "p" and len(body[0]) == 0
            and not (body.text or "").strip() and not (body[0].tail or "").strip()
            and "\n" in (body[0].text or "")):
        node = body[0]
        path = tree.getpath(node) + "/text()[1]"
        offset = 0
        runs = []
        for line in node.text.splitlines(keepends=True):
            if line.strip():
                if runs and (line.strip().isdigit() or not any(char.isalnum() for char in line)):
                    runs[-1][1] = offset + len(line)
                else:
                    runs.append([offset, offset + len(line)])
            offset += len(line)
        for start, end in runs:
            fragment = node.makeelement("p")
            fragment.text = node.text[start:end]
            text = xmltotxt(fragment, include_formatting=False).strip()
            if text:
                blocks.append({"text": text, "tag": "p",
                               "locator": f"substring({path}, {start + 1}, {end - start})"})
        return blocks

    # Keep the existing handling for every structured XML extraction.
    if body.text and body.text.strip():
        blocks.append({"text": body.text.strip(), "tag": body.tag,
                       "locator": tree.getpath(body) + "/text()[1]"})
    for node in body:
        text = xmltotxt(node, include_formatting=False).strip()
        if text:
            blocks.append({"text": text, "tag": node.tag, "locator": tree.getpath(node)})
    return blocks


def reveal_streamed_content(tree, source):
    """Expose only completed React Suspense segments declared by the source.

    Streaming HTML initially parks rendered content in a hidden div. Its terminal
    $RC call reveals that segment in a browser; pruning hidden nodes beforehand
    discards real article text. Do not execute scripts or expose other hidden UI.
    The acquired original and the independent reference inventory stay unchanged.
    """
    boundary_tree = None
    for script in tree.xpath("//script[not(@src)]"):
        call = re.search(
            r'(?:^|[;}])\s*\$RC\("(B:\d+)","(S:\d+)"\)\s*;?\s*$',
            script.text or "",
        )
        if call is None:
            continue
        # Trafilatura's parser removes comments. Preserve them in a separate
        # verification tree only when a completed stream call is present.
        if boundary_tree is None:
            boundary_tree = fromstring(source, parser=HTMLParser(remove_comments=False))
        boundaries = boundary_tree.xpath("//template[@id=$id]", id=call[1])
        segments = tree.xpath("//div[@hidden and @id=$id]", id=call[2])
        if len(boundaries) != 1 or len(segments) != 1:
            continue
        marker = boundaries[0].getprevious()
        if marker is None or isinstance(marker.tag, str) or marker.text != "$?":
            continue
        del segments[0].attrib["hidden"]


def main():
    source = sys.stdin.buffer.read().decode("utf-8")
    tree = trafilatura.load_html(source)
    if tree is not None:
        reveal_streamed_content(tree, source)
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
    blocks = readable_blocks(document.body)
    print(json.dumps({"version": trafilatura.__version__, "metadata": metadata, "blocks": blocks}, ensure_ascii=False))


if __name__ == "__main__":
    main()
