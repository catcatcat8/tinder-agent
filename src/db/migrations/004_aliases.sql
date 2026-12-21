-- Other names for a contact (nicknames, Russian spelling, emoji handle): used by /c, captions and the resolver.
ALTER TABLE contacts ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]';
