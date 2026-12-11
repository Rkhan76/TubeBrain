# Detect the language of the question (in code), so we can tell the LLM directly which language to answer in.
# When left to the LLM, it sometimes picked up the transcript's language (Hindi).
#
# Three cases: English, Hindi (Devanagari), Hinglish (Hindi in Roman letters).
# This is a simple guess (a word list), not perfect. If it guesses wrong, the system prompt's rule
# still acts as a safety net.

import re

# Common Hinglish words that do not occur in English. Words like "me", "to", "the", "do" were
# left out on purpose, because they exist in English too.
_HINGLISH_WORDS = {
    "hai", "hain", "tha", "thi", "kya", "kaun", "kaise", "kaisa", "kaisi", "kyun", "kyu", "kyon",
    "kab", "kahan", "kitna", "kitne", "kitni", "ka", "ki", "ke", "ko", "mein", "nahi", "nahin",
    "aur", "liye", "bhi", "toh", "batao", "bataiye", "samjhao", "hota", "hoti", "hote",
    "wala", "wali", "wale", "kaun", "uske", "unka", "iska", "isme", "usme", "karna", "kare",
}

_DEVANAGARI = re.compile(r"[ऀ-ॿ]")
_LETTERS = re.compile(r"[^\W\d_]", re.UNICODE)


def detect_language(text: str) -> str:
    """Return: 'English', 'Hindi (Devanagari script)' or 'Hinglish (Hindi written in Roman letters)'."""
    letters = _LETTERS.findall(text)
    if letters:
        devanagari = len(_DEVANAGARI.findall(text))
        if devanagari / len(letters) > 0.3:
            return "Hindi (Devanagari script)"

    words = re.findall(r"[a-zA-Z]+", text.lower())
    if any(word in _HINGLISH_WORDS for word in words):
        return "Hinglish (Hindi written in Roman letters)"
    return "English"
