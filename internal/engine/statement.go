package engine

import (
	"regexp"
	"strings"
)

// skipComments drops the whitespace and comments a statement starts with.
// ok is false when it starts with a comment the server executes (MySQL's
// /*! … */ and MariaDB's /*M! … */), or with an unterminated comment:
// then what the statement does cannot be told from its text.
func skipComments(sql, driver string) (rest string, ok bool) {
	for {
		sql = strings.TrimLeft(sql, " \t\r\n\f\v")
		switch {
		case strings.HasPrefix(sql, "--"):
			sql = afterLine(sql)
		case driver == "mysql" && strings.HasPrefix(sql, "#"):
			sql = afterLine(sql)
		case strings.HasPrefix(sql, "/*"):
			if driver == "mysql" && (strings.HasPrefix(sql, "/*!") || strings.HasPrefix(sql, "/*M!")) {
				return sql, false
			}
			end := strings.Index(sql[2:], "*/")
			if end < 0 {
				return sql, false
			}
			sql = sql[2+end+2:]
		default:
			return sql, true
		}
	}
}

func afterLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return ""
}

var (
	firstWord = regexp.MustCompile(`^[A-Za-z]+`)
	// Words that make a WITH write: PostgreSQL allows INSERT, UPDATE, DELETE
	// and MERGE inside a CTE. Matched anywhere, names and strings included,
	// so a false match only costs the early stop.
	writeWord = regexp.MustCompile(`(?i)\b(INSERT|UPDATE|DELETE|MERGE|INTO)\b`)
)

// stopsSafely reports whether a statement may be cancelled once enough rows
// were read, without undoing anything: it only reads. Anything not
// recognised is read to the end, as before.
//
// A SELECT can still call a function that writes; cancelling it then undoes
// that write, which is why the early stop is limited to statements run
// outside a transaction and the README says so.
func stopsSafely(sql, driver string) bool {
	rest, ok := skipComments(sql, driver)
	if !ok {
		return false
	}
	// Several statements in one string (the UI splits them, the API need
	// not): cancelling would skip the ones after, so read to the end. A
	// semicolon inside a string literal only costs the early stop.
	if strings.Contains(strings.TrimRight(rest, "; \t\r\n"), ";") {
		return false
	}
	switch strings.ToUpper(firstWord.FindString(rest)) {
	case "SELECT", "TABLE", "VALUES", "SHOW":
		// SELECT … INTO creates a table (PostgreSQL) or writes variables
		// and files (MySQL); none of them returns rows to stop early on,
		// but stay out of their way all the same.
		return !writeWord.MatchString(rest)
	case "WITH":
		return !writeWord.MatchString(rest)
	}
	return false
}
