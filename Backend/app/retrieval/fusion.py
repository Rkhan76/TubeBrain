# Reciprocal Rank Fusion (RRF): combine the separate rankings of vector and keyword into one.
# Scores (cosine vs ts_rank) are on different scales, so we do not add them.
# We look only at RANK: a chunk that is high in both ends up on top.

def rrf(rankings: list[list[int]], k: int = 60) -> list[int]:
    """rankings: a list of ids from each search (best first). Returns: the combined ids, best first."""
    scores: dict[int, float] = {}
    for ranking in rankings:
        for rank, chunk_id in enumerate(ranking):
            scores[chunk_id] = scores.get(chunk_id, 0.0) + 1.0 / (k + rank + 1)
    return sorted(scores, key=lambda cid: scores[cid], reverse=True)
