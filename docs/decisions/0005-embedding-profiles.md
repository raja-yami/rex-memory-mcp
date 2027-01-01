# 0005. Opt-in multilingual embeddings (2027-01-01)

Keep unprefixed MiniLM as the default. Select q8 multilingual E5 for Indonesian
and mixed text by explicit profile. Store the effective model and non-default
profile together in embedding_model_id so equal dimensions cannot hide a
prefix change. Preserve legacy IDs for default. Require CLI reindex on change.
Keep schema v4 and existing lexical tokenization. Strict offline is opt-in.
Measure process RSS separately from download size before recommending E5.
