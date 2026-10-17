"""Bounded DDGS search; publisher URLs remain candidates, not source evidence."""
import json
import sys


def main():
    query = sys.argv[1]
    if not query.strip() or len(query) > 1200:
        raise ValueError('Expected a bounded public search query')
    try:
        from ddgs import DDGS
    except ImportError:
        return {'status': 'needs_configuration', 'error': 'Install pinned connector requirements', 'results': []}
    try:
        with DDGS(timeout=8) as search:
            results = search.text(query, backend='auto', max_results=20)
        if not results:
            return {'status': 'error', 'error': 'No results returned; empty coverage is not confirmed', 'results': []}
        return {'status': 'available', 'results': results}
    except Exception as error:
        return {'status': 'error', 'error': type(error).__name__, 'results': []}


if __name__ == '__main__':
    print(json.dumps(main(), ensure_ascii=False))
