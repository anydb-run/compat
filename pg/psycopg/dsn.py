"""Connection-string helpers shared by the psycopg wire suite."""

from urllib.parse import quote

URI_SCHEME_LI = ("postgres://", "postgresql://")


def keyword_quote(value):
    """Quotes one libpq keyword/value field when it needs escaping."""
    if value and not any(ch in value for ch in " \t\n\r'\\"):
        return value
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def param_add(dsn, key, value):
    """Adds one parameter without corrupting URI or keyword/value DSNs."""
    if dsn.lower().startswith(URI_SCHEME_LI):
        sep = "&" if "?" in dsn else "?"
        return dsn + sep + key + "=" + quote(value, safe="")
    sep = "" if dsn.endswith(" ") else " "
    return dsn + sep + key + "=" + keyword_quote(value)
