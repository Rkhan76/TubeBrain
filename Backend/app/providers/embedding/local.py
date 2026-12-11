# Local model (on your own machine, free). Runs via sentence-transformers.

from app.providers.embedding.base import EmbeddingError


def _prefixes_for(model_name: str) -> tuple[str, str]:
    """(query_prefix, document_prefix). e5 models need these added in front of the text,
    otherwise quality drops. Models like bge-m3 do not need them."""
    if "e5" in model_name.lower():
        return "query: ", "passage: "
    return "", ""


class LocalEmbedder:
    def __init__(self, model_name: str, expected_dim: int):
        # Import here, inside: sentence-transformers (torch) is heavy, and when using a remote
        # provider there is no need to load it at all.
        from sentence_transformers import SentenceTransformer

        self.model_name = model_name
        self._model = SentenceTransformer(model_name)
        # Newer sentence-transformers renamed the method; this works on both versions
        get_dim = getattr(self._model, "get_embedding_dimension", None) or (
            self._model.get_sentence_embedding_dimension
        )
        self.dim = get_dim()
        self._query_prefix, self._doc_prefix = _prefixes_for(model_name)

        if self.dim != expected_dim:
            raise EmbeddingError(
                f"{model_name} ka dim {self.dim} hai par EMBEDDING_DIM={expected_dim} hai"
            )

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        vectors = self._model.encode(
            [self._doc_prefix + t for t in texts],
            batch_size=16,
            normalize_embeddings=True,   # for cosine search
        )
        return vectors.tolist()

    def embed_query(self, text: str) -> list[float]:
        vector = self._model.encode(self._query_prefix + text, normalize_embeddings=True)
        return vector.tolist()
