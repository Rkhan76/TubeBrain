# ---------------------------------------------------------------
# The embedder's "contract". All the other code (chunker, search, pipeline) talks only to this
# interface, never directly to a model/vendor.
# So moving from a local model to a remote API = just changing .env.
# ---------------------------------------------------------------

from typing import Protocol


class Embedder(Protocol):
    model_name: str   # saved in the DB with the chunks (which model produced them)
    dim: int          # size of the vector; this is the pgvector column `vector(dim)`

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        """For chunks (at ingestion time, in batches)."""
        ...

    def embed_query(self, text: str) -> list[float]:
        """For the user's question. Some models treat documents and queries differently
        (a prefix in e5), so these are two separate functions."""
        ...


class EmbeddingError(Exception):
    """Embedding failed (remote API error, wrong dimension, etc.)."""
    pass
