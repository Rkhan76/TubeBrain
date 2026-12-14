# Remote model. Any service that offers an OpenAI-style `POST {base_url}/embeddings`
# (OpenAI, Ollama, vLLM, LM Studio, and many other providers) works with this.
# It also works when the service runs on your own server.
#
# .env example:
#   EMBEDDING_PROVIDER=openai_compatible
#   EMBEDDING_BASE_URL=https://api.example.com/v1
#   EMBEDDING_API_KEY=...
#   EMBEDDING_MODEL=<the provider's model name>
#   EMBEDDING_DIM=<that model's dimension>

import httpx

from app.providers.embedding.base import EmbeddingError

BATCH_SIZE = 64   # this many texts per request (providers impose limits if you send more)


class OpenAICompatibleEmbedder:
    def __init__(self, model_name: str, dim: int, base_url: str, api_key: str | None):
        self.model_name = model_name
        self.dim = dim
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"), headers=headers, timeout=60.0
        )

    def _embed(self, texts: list[str]) -> list[list[float]]:
        try:
            resp = self._client.post(
                "/embeddings", json={"model": self.model_name, "input": texts}
            )
            resp.raise_for_status()
        except httpx.HTTPError as e:
            raise EmbeddingError(f"Embedding API failed: {e}") from e

        # We do not assume the response order matches the input; we sort by `index`
        items = sorted(resp.json()["data"], key=lambda item: item["index"])
        vectors = [item["embedding"] for item in items]

        for v in vectors:
            if len(v) != self.dim:
                raise EmbeddingError(
                    f"{self.model_name} ne {len(v)} dim diya, par EMBEDDING_DIM={self.dim} hai"
                )
        return vectors

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for i in range(0, len(texts), BATCH_SIZE):
            vectors.extend(self._embed(texts[i : i + BATCH_SIZE]))
        return vectors

    def embed_query(self, text: str) -> list[float]:
        return self._embed([text])[0]
