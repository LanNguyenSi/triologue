#!/usr/bin/env python3
"""Structural checks for one nginx config, run on directives, not on lines.

Used by scripts/nginx-configs.test.sh (usage: nginx-config-lint.py <file>
<label> <min-upload-mb>). The tokenizer follows the parts of nginx syntax
these configs use: `#` starts a comment at the start of a token, single and
double quotes make `;`, `{`, `}` and whitespace text, `${name}` is one word
(any other `${` is refused, nginx would end the word earlier), a backslash
keeps the next character literal. Directives end at `;`, blocks open at `{`
and close at `}`, so two directives on one line, a directive spread over
several lines, a commented-out directive and a respaced header look the same
here as they do to nginx. It is not a full nginx parser: inside the two
/api/ blocks only an allow-list of directives is accepted (the files block
also takes error_log from level crit and proxy_max_temp_file_size 0), rewrite and
error_page are refused anywhere in the file, if/return/set/break are refused
at server level in the server that holds the /api/ blocks, an access_log path
with a variable is refused, a proxied prefix location must carry ^~ or = at
every level of the location tree whose level also holds a regex (~, ~*) or
predicate ($) location (nginx resolves locations one level at a time and
tries a regex or predicate before a plain prefix wins, so location ~ \.html$
would take /socket.io/x.html off its proxy and serve it from disk, and a
nested location is only reached through the one that holds it, so a plain
outer prefix cannot hide a nested ^~ proxy and a nested regex or predicate
takes a plain proxied prefix out of its outer block; the proxying location's
own level counts as well, so a regex or predicate nested directly inside it
takes every path it matches off its proxy whatever modifier that location
carries, while an exact match = needs nothing at the levels above it, because
nginx returns NGX_OK up the chain from it; the modifier is read
spaced or joined (~x, ~*x, =x, ^~x), a one-word header starting with $ is a
predicate location whose path is the variable name as written and a proxying
one is never read as a plain prefix, an exact match = and a named
location @name are exempt, and a proxy_pass inside an if block of the
location counts as proxying), and anything it cannot parse fails. Known
residual: a second server block in the same file (default_server, or an
/api/ proxy_pass to a port the file itself listens on) is not modelled.
Every check below is expressed on that tree.

Second mode: nginx-config-lint.py <file> <label> <ignored> --security-headers
checks the SPA locations of the two frontend configs that serve it
(nginx/traefik.conf and the TLS template client/nginx.conf). The third argument is a
placeholder (the upload limit is not read in this mode). A location that
serves files from disk (no proxy_pass, no return, and a root or alias of its
own or a root at server level) must send Strict-Transport-Security,
X-Content-Type-Options and X-Frame-Options exactly once, with the exact value
and `always`; a proxied location must send none of them, counting what it
inherits from the server level (nginx inherits add_header from a level only
when the location sets none). The mode refuses, instead of guessing, shapes
its inheritance model does not follow: a nested location, an add_header inside
an if block, an include inside a server block, and an add_header outside any
server block. Residuals: a location that only uses try_files or a default root
(no root, alias or server-level root) is not seen as serving from disk,
responses nginx generates itself (redirects, 502) are not checked, a second
server block shares the same rules, and the real response headers are only
proven by scripts/nginx-behaviour.docker-test.sh for its fixed paths.

Prints one "PASS: ..." or "FAIL: ..." line per check; exit 1 if any FAIL.
"""
import re
import sys

# The variables the files log_format may use, and must all use: nginx's
# default "main" format minus the query-carrying part of $request, which the
# three request-line variables replace. Anything else ($request_uri, $args,
# $query_string, $is_args, $arg_<name>) can carry the file token; nothing of
# main may be dropped, because operators grep these lines for those fields.
ALLOWED_FORMAT_VARS = {
    "remote_addr", "remote_user", "time_local", "request_method", "uri",
    "server_protocol", "status", "body_bytes_sent", "http_referer",
    "http_user_agent", "http_x_forwarded_for",
}
UPLOAD_SOURCE = "server/src/routes/upload.ts"
SEP = " \t\r\n"
API_BLOCK_ALLOWED = {
    "client_max_body_size", "proxy_pass", "proxy_http_version", "proxy_set_header",
    "proxy_cache_bypass", "proxy_connect_timeout", "proxy_read_timeout",
    "proxy_send_timeout", "access_log", "absolute_redirect",
}
# Allowed in location ^~ /api/files/ only, and only in the form that keeps the
# request line (which carries the ?ft= file token) out of the error log.
FILES_BLOCK_ALLOWED = {"error_log", "proxy_max_temp_file_size"}
QUIET_LEVELS = {"crit", "alert", "emerg"}
FILE_REFUSED = {"rewrite", "error_page"}
SERVER_REFUSED = {"if", "return", "set", "break"}


class ParseError(Exception):
    pass


class Node:
    """A directive (name, args); a block if it has children (is_block)."""

    def __init__(self, name, args, line):
        self.name = name
        self.args = args
        self.line = line
        self.is_block = False
        self.children = []
        self.comments = []

    def walk(self):
        for c in self.children:
            yield c
            yield from c.walk()

    def all_comments(self):
        out = list(self.comments)
        for c in self.children:
            out.extend(c.all_comments())
        return out

    def direct(self, name):
        return [c for c in self.children if c.name == name]

    def deep(self, name):
        return [c for c in self.walk() if c.name == name]


def tokenize(text):
    """Yield (kind, value, line); kind is word, sym or comment."""
    i, n, line = 0, len(text), 1
    while i < n:
        ch = text[i]
        if ch == "\n":
            line += 1
            i += 1
        elif ch in SEP:
            i += 1
        elif ch == "#":
            j = text.find("\n", i)
            j = n if j < 0 else j
            yield ("comment", text[i + 1:j], line)
            i = j
        elif ch in ";{}":
            yield ("sym", ch, line)
            i += 1
        elif ch in "'\"":
            start, buf, i = line, [], i + 1
            while True:
                if i >= n:
                    raise ParseError("line %d: unterminated quoted string" % start)
                c = text[i]
                if c == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    esc = {"t": "\t", "r": "\r", "n": "\n", '"': '"',
                           "'": "'", "\\": "\\"}
                    buf.append(esc.get(nxt, "\\" + nxt))
                    if nxt == "\n":
                        line += 1
                    i += 2
                    continue
                if c == ch:
                    i += 1
                    break
                if c == "\n":
                    line += 1
                buf.append(c)
                i += 1
            if i < n and text[i] not in SEP + ";{})":
                raise ParseError("line %d: text directly after a closing quote" % line)
            yield ("word", "".join(buf), start)
        else:
            buf = []
            while i < n and text[i] not in SEP + ";{}":
                c = text[i]
                if c == "\\" and i + 1 < n:
                    buf.append(text[i:i + 2])
                    i += 2
                elif c == "$" and text.startswith("{", i + 1):
                    m = re.match(r"\$\{[A-Za-z0-9_]+\}", text[i:])
                    if not m:
                        raise ParseError("line %d: '${' without a closing '}' in the same word; nginx ends the word earlier than this script could follow, so the config is refused instead of guessed" % line)
                    buf.append(m.group(0))
                    i += len(m.group(0))
                else:
                    buf.append(c)
                    i += 1
            yield ("word", "".join(buf), line)


def parse(text):
    root = Node("<file>", [], 0)
    root.is_block = True
    stack, words = [root], []
    for kind, val, line in tokenize(text):
        if kind == "comment":
            stack[-1].comments.append(val)
        elif kind == "word":
            words.append((val, line))
        elif val in ";{":
            if not words:
                raise ParseError("line %d: unexpected %r" % (line, val))
            node = Node(words[0][0], [w for w, _ in words[1:]], words[0][1])
            stack[-1].children.append(node)
            words = []
            if val == "{":
                node.is_block = True
                stack.append(node)
        else:  # }
            if words:
                raise ParseError("line %d: directive %r has no terminating ;" % (line, words[0][0]))
            if len(stack) == 1:
                raise ParseError("line %d: unbalanced }" % line)
            stack.pop()
    if words:
        raise ParseError("directive %r has no terminating ;" % words[0][0])
    if len(stack) != 1:
        raise ParseError("unclosed block %r from line %d" % (stack[-1].name, stack[-1].line))
    return root


fails = 0


def ok(msg):
    print("PASS: %s" % msg)


def bad(msg):
    global fails
    fails += 1
    print("FAIL: %s" % msg)


def to_mb(value):
    m = re.fullmatch(r"([0-9]+)([kKmMgG]?)", value)
    if not m:
        return None
    num, unit = int(m.group(1)), m.group(2).lower()
    mult = {"k": 1 / 1024, "m": 1, "g": 1024, "": 1 / 1048576}[unit]
    return num, int(num * mult)


def proxy_directives(block):
    """proxy_set_header and proxy_*_timeout of a block as normalised strings,
    Upgrade and Connection (the handshake headers the files route never
    serves) left out."""
    out = set()
    for d in block.direct("proxy_set_header") + [
            c for c in block.children if re.fullmatch(r"proxy_[a-z_]+_timeout", c.name)]:
        if d.name == "proxy_set_header" and d.args and d.args[0].lower() in ("upgrade", "connection"):
            continue
        out.add(" ".join([d.name] + d.args))
    return out


def check_log_format(rel, root, files_block):
    accesses = files_block.direct("access_log")
    if not accesses:
        bad("%s: location ^~ /api/files/ sets no access_log, it keeps the default format with $request" % rel)
        return
    if len(accesses) != 1:
        extra = " ".join([accesses[1].name] + accesses[1].args)
        bad("%s: location ^~ /api/files/ has %d access_log directives but must have exactly one: nginx logs to every access_log that applies, so the extra directive '%s' (line %d) would log with it too"
            % (rel, len(accesses), extra, accesses[1].line))
        return
    acc = accesses[0]
    if len(acc.args) < 2 or acc.args[0] == "off" or acc.args[1].startswith(("buffer=", "gzip", "flush=", "if=")):
        bad("%s: location ^~ /api/files/ has 'access_log %s', which names no log_format (bare or off), so the location logs with the default main format and its query-carrying $request"
            % (rel, " ".join(acc.args)))
        return
    if "$" in acc.args[0]:
        bad("%s: location ^~ /api/files/ access_log path %s contains a variable: nginx expands it per request (the token can end up in a file name or in an error line on every request)" % (rel, acc.args[0]))
    fmt = acc.args[1]
    defs = [d for d in root.walk() if d.name == "log_format" and d.args and d.args[0] == fmt]
    if not defs:
        bad("%s: location ^~ /api/files/ logs with format \"%s\" which no log_format in %s defines" % (rel, fmt, rel))
        return
    nested = [d for d in defs if d not in root.children]
    if nested:
        bad("%s: log_format %s is not at http level (line %d is inside a block); in a conf.d file that means inside a server block, which nginx rejects"
            % (rel, fmt, nested[0].line))
    else:
        ok("%s: log_format %s sits at file top level, outside every block (these files are included inside http {})" % (rel, fmt))
    for d in defs:
        # nginx joins the format strings without a separator.
        body = "".join(d.args[1:])
        found = re.findall(r"\$(?:\{([A-Za-z0-9_]+)\}|([A-Za-z0-9_]+))", body)
        used = {a or b for a, b in found}
        if body.count("$") != len(found):
            bad("%s: log_format %s has a $ that is neither $name nor ${name} (only those are checked against the allow-list); nginx may still expand it and it could carry the file token" % (rel, fmt))
            continue
        unexpected = sorted(used - ALLOWED_FORMAT_VARS)
        missing = sorted(ALLOWED_FORMAT_VARS - used)
        if unexpected:
            bad("%s: log_format %s uses variable(s) %s, which is outside the allow-list of main-format variables minus the query and can carry the file token"
                % (rel, fmt, " ".join("$" + v for v in unexpected)))
        elif missing:
            bad("%s: log_format %s drops variable(s) %s of nginx's main format; it must mirror main minus only the query"
                % (rel, fmt, " ".join("$" + v for v in missing)))
        else:
            ok("%s: location ^~ /api/files/ logs with format %s, exactly the main format minus the query" % (rel, fmt))


def split_pass(value):
    m = re.fullmatch(r"(?:https?://)?([^/?]*)([^?]*)(\?.*)?", value)
    return m.group(1), m.group(2), m.group(3)


def location_modifier(args):
    """(modifier, path) for a location header. Reads nginx's spaced form
    (["~", "x"]) and its joined forms (["~x"], ["~*x"], ["=x"], ["^~x"]), as
    nginx's ngx_http_core_location does for a one-word header: a leading =, ^~,
    ~* or ~ is the modifier. "@name" is a named location and "$name" a
    predicate location, whose path is the variable name as written. modifier
    is one of "", "=", "~", "~*", "^~", "@" or "$" ("" is a plain prefix)."""
    if not args:
        return "", ""
    if len(args) >= 2 and args[0] in ("=", "~", "~*", "^~"):
        return args[0], args[1]
    head = args[0]
    if head.startswith("@"):
        return "@", head
    if head.startswith("$"):
        return "$", head
    if head.startswith("^~"):
        return "^~", head[2:]
    if head.startswith("~*"):
        return "~*", head[2:]
    if head.startswith("~") and not head.startswith("~*"):
        return "~", head[1:]
    if head.startswith("="):
        return "=", head[1:]
    return "", head


def location_proxies(loc):
    """True when the location proxies: a proxy_pass directly in it or inside
    an if block of it, but not one inside a nested location. Every location,
    nested included, is then judged by rule D on its own chain of server and
    location blocks, the way nginx resolves a request one level at a time: a
    ^~ on a nested location counts only at its own level, and a plain outer
    location is reported when a regex or predicate location shares its level
    (--security-headers still refuses nested locations instead of
    modelling them)."""
    for c in loc.children:
        if c.name == "proxy_pass" and not c.is_block:
            return True
        if c.is_block and c.name != "location" and location_proxies(c):
            return True
    return False


def check(rel, root, min_mb):
    locs = [d for d in root.walk() if d.name == "location" and d.is_block]
    api, files = [], []
    for loc in locs:
        if loc.args == ["^~", "/api/"]:
            api.append(loc)
        elif loc.args == ["^~", "/api/files/"]:
            files.append(loc)
        elif any("/api" in a.lower() for a in loc.args):
            hdr = " ".join(loc.args)
            if loc.args == ["/api/files/"]:
                bad("%s: line %d: location /api/files/ uses the plain prefix form; a regex location (location ~ \\.html$) would take /api/files/x.html, serve it as the SPA page and log the token, so the block must be written \"location ^~ /api/files/\"" % (rel, loc.line))
            elif loc.args == ["/api/"]:
                bad("%s: line %d: location /api/ uses the plain prefix form; a regex location (location ~ \\.html$) beats a plain prefix and can take an /api/ path, so the block must be written \"location ^~ /api/\"" % (rel, loc.line))
            else:
                bad("%s: line %d: location %s is an /api/ location other than the two canonical ones (^~ /api/, ^~ /api/files/); it can take a request away from them and bypass the body limit or the query-free log" % (rel, loc.line, hdr))
    if len(api) != 1:
        bad("%s: %s location ^~ /api/ block (found %d); every config in this list proxies /api/, so exactly one must exist in the ^~ form (a missing block fails, it does not skip)"
            % (rel, "no" if not api else "more than one", len(api)))
        return
    api_block = api[0]

    # The two /api/ blocks take only directives from an allow-list. A nested
    # location or if applies only to the requests it matches, an include hides
    # what it adds, and rewrite, try_files, error_page or return move a
    # request to another location that has neither the body limit nor the
    # query-free log (set is refused only because it is not listed). An
    # allow-list closes that class; a deny-list cannot.
    for blk in [api_block] + files:
        for d in blk.walk():
            if d.name == "location" and d.args == ["^~", "/api/files/"]:
                continue
            if blk is not api_block and d.name in FILES_BLOCK_ALLOWED and not d.is_block:
                if d.name == "error_log" and not (len(d.args) == 2 and d.args[1] in QUIET_LEVELS):
                    bad("%s: line %d: '%s' inside location ^~ /api/files/ must name the level %s: at a lower level the error log writes the request line with the file token"
                        % (rel, d.line, " ".join([d.name] + d.args), ", ".join(sorted(QUIET_LEVELS))))
                elif d.name == "proxy_max_temp_file_size" and d.args != ["0"]:
                    bad("%s: line %d: '%s' inside location ^~ /api/files/ must be 0: a response spooled to a temporary file logs a warning with the request line"
                        % (rel, d.line, " ".join([d.name] + d.args)))
                continue
            if d.name not in API_BLOCK_ALLOWED or d.is_block:
                bad("%s: line %d: '%s' inside location %s is not on the allow-list of the /api/ blocks (%s); anything else can route a request around the body limit or the query-free log"
                    % (rel, d.line, " ".join([d.name] + d.args), " ".join(blk.args), ", ".join(sorted(API_BLOCK_ALLOWED))))
    # Server-level and http-level directives that rewrite or answer a request
    # before or instead of location matching, or redirect it internally on an
    # error, would take /api/files/ requests away from their location: refused
    # in the whole file (none of the configs needs them).
    for d in root.walk():
        if d.name in FILE_REFUSED:
            bad("%s: line %d: '%s' is refused anywhere in these configs: it can move an /api/ request into a location with the 1 MB default body limit or the default log format, which logs the token"
                % (rel, d.line, " ".join([d.name] + d.args)))
    # In the server that holds the /api/ blocks, server-level if and return
    # answer before location matching, in the default log format.
    for srv in [d for d in root.walk() if d.name == "server" and d.is_block]:
        if any(x is api_block for x in srv.walk()):
            for d in srv.children:
                if d.name in SERVER_REFUSED:
                    bad("%s: line %d: server-level '%s' in the server that holds location ^~ /api/; it answers before location matching, logs the token in the default format and refuses uploads"
                        % (rel, d.line, " ".join([d.name] + d.args)))

    # A: body limit inside location ^~ /api/
    cms = api_block.direct("client_max_body_size")
    if len(cms) != 1:
        bad("%s: %s client_max_body_size directly inside location ^~ /api/ (nginx's 1 MB default answers 413 for the server's %d MB uploads)"
            % (rel, "no" if not cms else "more than one", min_mb))
    else:
        val = cms[0].args[0] if len(cms[0].args) == 1 else ""
        parsed = to_mb(val)
        if parsed is None:
            bad("%s: unparsable client_max_body_size value: %s" % (rel, " ".join(cms[0].args)))
        elif parsed[0] == 0:
            bad("%s: client_max_body_size 0 is nginx's unlimited, the limit must stay finite" % rel)
        elif parsed[1] < min_mb:
            bad("%s: client_max_body_size %s is below the %d MB upload limit" % (rel, val, min_mb))
        else:
            ok("%s: client_max_body_size %s inside location ^~ /api/ covers a %d MB upload" % (rel, val, min_mb))
    if any(UPLOAD_SOURCE in c for c in api_block.all_comments()):
        ok("%s: location ^~ /api/ names where the server-side limit lives" % rel)
    else:
        bad("%s: no comment inside location ^~ /api/ naming %s (MAX_FILE_SIZE)" % (rel, UPLOAD_SOURCE))

    # B: the files route is logged without the query string
    if len(files) != 1:
        bad("%s: %s location ^~ /api/files/ block (found %d), the ?ft= file token query would be logged in the clear"
            % (rel, "no" if not files else "more than one", len(files)))
    else:
        fb = files[0]
        check_log_format(rel, root, fb)
        ar = fb.direct("absolute_redirect")
        if len(ar) == 1 and ar[0].args == ["off"]:
            ok("%s: location ^~ /api/files/ sets absolute_redirect off, a redirect built here stays relative and cannot carry the token in an absolute http:// URL" % rel)
        else:
            bad("%s: location ^~ /api/files/ does not set absolute_redirect off exactly once; a request nginx redirects here (for example /api/files without the trailing slash) gets an absolute Location built from the request line, token included" % rel)
        touched = [d for d in [fb] + list(fb.walk())
                   if any(re.search(r"\$(\{)?(args|is_args)\b", a) for a in d.args)]
        if touched:
            bad("%s: location ^~ /api/files/ rewrites $args (line %d), the server would lose the query token it needs" % (rel, touched[0].line))
        else:
            ok("%s: location ^~ /api/files/ leaves $args untouched, the proxied request keeps the query" % rel)

        fp, ap = fb.direct("proxy_pass"), api_block.direct("proxy_pass")
        files_pp = fp[0].args[0] if len(fp) == 1 and len(fp[0].args) == 1 else ""
        api_pp = ap[0].args[0] if len(ap) == 1 and len(ap[0].args) == 1 else ""
        fhost, fpath, fquery = split_pass(files_pp)
        ahost = split_pass(api_pp)[0]
        if fquery is not None:
            bad("%s: proxy_pass in location ^~ /api/files/ sets the query string itself" % rel)
        else:
            ok("%s: proxy_pass in location ^~ /api/files/ carries no query rewrite" % rel)
        if ahost and fhost == ahost:
            ok("%s: location ^~ /api/files/ proxies to the same upstream as location ^~ /api/ (%s)" % (rel, fhost))
        else:
            bad("%s: location ^~ /api/files/ proxies to \"%s\", not the location ^~ /api/ upstream \"%s\"" % (rel, fhost, ahost))
        if fpath in ("", "/api/files/"):
            ok("%s: location ^~ /api/files/ proxy_pass path preserves /api/files/ (%s)" % (rel, files_pp))
        else:
            bad("%s: location ^~ /api/files/ proxy_pass rewrites the path to \"%s\"" % (rel, fpath))

        # C: the files block cannot drift from the /api/ block
        missing = sorted(proxy_directives(api_block) - proxy_directives(fb))
        for m in missing:
            bad("%s: location ^~ /api/files/ is missing \"%s\", which location ^~ /api/ sets" % (rel, m))
        if not missing:
            ok("%s: location ^~ /api/files/ repeats every proxy_set_header and proxy_*_timeout of location ^~ /api/ (Upgrade and Connection excepted)" % rel)

    offs = [d for d in root.deep("access_log") if d.args and d.args[0] == "off"]
    if offs:
        bad("%s: switches the access log off (line %d)" % (rel, offs[0].line))
    else:
        ok("%s: access log stays on" % rel)

    # D: a proxied prefix location must carry ^~ or = at every level of the
    # location tree whose level also holds a regex (~ or ~*) or predicate ($)
    # location. nginx resolves a request one level at a time (a nested
    # location is only reached through the location that holds it) and tries
    # a regex or predicate at that level before a plain prefix there wins, so
    # location ~ \.html$ takes /socket.io/x.html off a plain prefix and
    # serves it from disk. For a proxying prefix the rule walks its chain
    # from the server block down: at each level a regex or predicate sits in,
    # the chain member there (the location itself or its outer location) must
    # be ^~ or =, so a plain outer prefix cannot hide a nested ^~ proxy and a
    # nested regex or predicate cannot take a plain proxied prefix out of its
    # outer block; the proxying location's own level is checked too, because
    # it also starts with noregex=0, so a regex or predicate nested directly
    # in it takes a matching path off its proxy and no modifier on the
    # proxying location keeps it away; and an exact match = is exempt at the
    # levels above it, because it returns NGX_OK up the chain and nginx then
    # never tries a regex or predicate above it. A plain prefix carries no
    # modifier; ^~, =, ~, ~* and $ are read from the header whether written
    # spaced or joined, and a named location (@name) is only reached by an
    # internal redirect, never matched against a request path. A proxying
    # predicate location is a taker, not a plain prefix, and is never reported
    # as one; a chain member that is itself a taker is reported with a generic
    # wording (no example path, no ^~ advice); a proxy_pass held only inside
    # an if block still counts as proxying.
    mods = {loc: location_modifier(loc.args) for loc in locs}
    ancestors_of = {}
    for d, anc in with_ancestors(root):
        ancestors_of[d] = anc

    def level_of(loc):
        """The block a location is matched at: its nearest enclosing server
        or location block (an if or any other block forms no level)."""
        for anc in reversed(ancestors_of[loc]):
            if anc.name in ("server", "location"):
                return anc
        return root

    takers_at = {}
    for loc in locs:
        if mods[loc][0] in ("~", "~*", "$"):
            takers_at.setdefault(level_of(loc), []).append(loc)

    d_bad = 0
    for loc in locs:
        mod, path = mods[loc]
        if mod not in ("", "^~", "=") or not location_proxies(loc):
            continue
        # The proxying location's own level starts with noregex=0: a regex or
        # predicate location nested directly in it is tried there before its
        # proxy_pass answers, and no modifier on the proxying location keeps
        # it away, so such a nested taker takes every path it matches off the
        # proxy unless it proxies itself.
        for taker in loc.children:
            if (taker.name == "location" and taker.is_block
                    and mods[taker][0] in ("~", "~*", "$")
                    and not location_proxies(taker)):
                d_bad += 1
                bad("%s: line %d: location %s proxies and directly holds nested taker location %s (line %d), which does not proxy; nginx tries the taker at the proxying location's own level before that location's proxy_pass answers, so every path it matches goes to it instead of the proxy, and no ^~ or = on the proxying location prevents this, so the nested taker must be moved out of location %s or removed"
                    % (rel, loc.line, " ".join(loc.args), " ".join(taker.args), taker.line, " ".join(loc.args)))
        if mod == "=":
            # An exact match returns NGX_OK up the chain, so nginx never tries
            # a regex or predicate at a level above it: the levels above an
            # exact-match proxy are not its concern.
            continue
        chain = [anc for anc in ancestors_of[loc]
                 if anc.name in ("server", "location")] + [loc]
        for scope, member in zip(chain, chain[1:]):
            takers = takers_at.get(scope)
            if not takers:
                continue
            if mods[member][0] in ("^~", "="):
                continue
            d_bad += 1
            taker = takers[0]
            tmod, _ = mods[taker]
            taker_hdr = "location %s" % " ".join(taker.args)
            if mods[member][0]:
                # The chain member at that level is itself a taker (a predicate
                # or regex location), so calling it a plain prefix, giving an
                # example path under its name and advising a ^~ for it would
                # all be wrong: only a generic wording fits.
                bad("%s: line %d: location %s proxies nested inside location %s (line %d), which is no plain prefix, and the level that location sits at holds %s (line %d); nginx reaches the proxy only through that outer location, and the regex or predicate location at that level is tried before a plain prefix there wins, so no prefix modifier on the proxying location can keep the taker away and the nesting or the taker must be changed"
                    % (rel, loc.line, " ".join(loc.args), " ".join(member.args), member.line, taker_hdr, taker.line))
            elif member is not loc:
                bad("%s: line %d: location %s proxies nested inside location %s (line %d), a plain prefix whose level holds %s (line %d); nginx reaches the nested proxy only through that outer plain prefix, which the regex or predicate location at that level wins before, so a path like %sx.html never reaches the proxy, so the outer block must be written \"location ^~ %s\""
                    % (rel, loc.line, " ".join(loc.args), " ".join(member.args), member.line, taker_hdr, taker.line, mods[member][1], mods[member][1]))
            elif scope.name != "server":
                bad("%s: line %d: location %s proxies with a plain prefix inside location %s (line %d), whose level holds %s (line %d); nginx tries the regex or predicate location at that level before a plain prefix wins, so a path like %sx.html goes to it instead of the proxy, so the block must be written \"location ^~ %s\""
                    % (rel, loc.line, " ".join(loc.args), " ".join(scope.args), scope.line, taker_hdr, taker.line, path, path))
            elif tmod == "$":
                bad("%s: line %d: location %s proxies with a plain prefix while the file has a predicate location %s (line %d); nginx tests the predicate before a plain prefix wins, so a request under %s that it matches is taken off the proxy and served by that location, so the block must be written \"location ^~ %s\""
                    % (rel, loc.line, " ".join(loc.args), " ".join(taker.args), taker.line, path, path))
            else:
                bad("%s: line %d: location %s proxies with a plain prefix while the file has a regex location (line %d); nginx tries a regex before a plain prefix wins, so the regex (for example location ~ \\.html$) takes a path like %sx.html off the proxy and serves it from disk, so the block must be written \"location ^~ %s\""
                    % (rel, loc.line, " ".join(loc.args), taker.line, path, path))
    if takers_at and not d_bad:
        ok("%s: every proxied prefix location carries ^~ or = at each level whose level holds a regex or predicate location, so none of them can take a path away from a proxy" % rel)


REQUIRED_HEADERS = {
    "strict-transport-security": "max-age=15552000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
}


def effective_headers(server, loc):
    """add_header directives that apply to a location: its own, or, when it
    has none, the server level's (nginx inherits add_header only from a level
    that sets none)."""
    own = loc.direct("add_header")
    return own if own else server.direct("add_header")


def with_ancestors(node, chain=()):
    """Yield (descendant, ancestors) for every node below `node`."""
    for c in node.children:
        yield c, chain + (node,)
        yield from with_ancestors(c, chain + (node,))


def unmodelled_shapes(rel, root):
    """FAIL lines for config shapes the inheritance model below does not
    follow. The check refuses them instead of guessing, because each one lets
    nginx send (or drop) a header in a way the model would not see."""
    for d, anc in with_ancestors(root):
        names = [a.name for a in anc]
        if d.name == "add_header" and "server" not in names:
            bad("%s: add_header outside any server block (line %d), nginx would inherit it into every location that sets none of its own, proxied ones included"
                % (rel, d.line))
        if d.name == "location" and d.is_block and "location" in names:
            bad("%s: nested location %s (line %d), its headers and inheritance are not modelled"
                % (rel, " ".join(d.args), d.line))
        if d.name == "if" and d.is_block and d.deep("add_header"):
            bad("%s: add_header inside an if block (line %d), a matching request changes the headers and the model does not follow it"
                % (rel, d.line))
        if d.name == "include" and "server" in names:
            bad("%s: include inside a server block (line %d), the included file is not read and may add or drop headers"
                % (rel, d.line))


def check_security_headers(rel, root):
    """Every location that serves files from disk must send the three
    security headers with their exact value and `always`, and no location that
    proxies may send any of them (the upstream sets its own, a second
    add_header would duplicate the header). A location counts as serving from
    disk when it neither proxies (proxy_pass) nor answers itself (return) and
    has a root or alias of its own or inherits a root from the server level.
    Config shapes the model does not follow are refused (unmodelled_shapes)."""
    servers = [d for d in root.walk() if d.name == "server" and d.is_block]
    if not servers:
        bad("%s: no server block to check security headers in" % rel)
        return
    unmodelled_shapes(rel, root)
    served = 0
    for srv in servers:
        server_root = bool(srv.direct("root"))
        for loc in [d for d in srv.children if d.name == "location" and d.is_block]:
            hdrs = {}
            for h in effective_headers(srv, loc):
                if h.args:
                    hdrs.setdefault(h.args[0].lower(), []).append(h)
            where = "location %s" % " ".join(loc.args)
            if loc.direct("proxy_pass"):
                extra = sorted(set(hdrs) & set(REQUIRED_HEADERS))
                if extra:
                    bad("%s: proxied %s sets %s, which duplicates the header the upstream sends"
                        % (rel, where, ", ".join(extra)))
                else:
                    ok("%s: proxied %s sets none of the security headers" % (rel, where))
            elif loc.direct("return"):
                continue
            elif loc.direct("root") or loc.direct("alias") or server_root:
                served += 1
                for name, value in REQUIRED_HEADERS.items():
                    found = hdrs.get(name, [])
                    good = [h for h in found if h.args[1:] == [value, "always"]]
                    if len(found) == 1 and good:
                        ok("%s: %s sends %s with always" % (rel, where, name))
                    else:
                        bad("%s: %s (line %d) does not send %s exactly once as '%s' with always (a location with any add_header of its own inherits none from the server level)"
                            % (rel, where, loc.line, name, value))
    if served == 0:
        bad("%s: no location serves files from disk, nothing serves the SPA" % rel)


def main():
    if len(sys.argv) == 5 and sys.argv[4] == "--security-headers":
        path, rel = sys.argv[1], sys.argv[2]
        try:
            with open(path, encoding="latin-1") as fh:
                root = parse(fh.read())
        except ParseError as e:
            bad("%s: cannot parse as nginx syntax: %s" % (rel, e))
            return 1
        check_security_headers(rel, root)
        return 1 if fails else 0
    if len(sys.argv) != 4:
        print("usage: nginx-config-lint.py <file> <label> <min-upload-mb> | <file> <label> <ignored> --security-headers", file=sys.stderr)
        return 2
    path, rel, min_mb = sys.argv[1], sys.argv[2], int(sys.argv[3])
    try:
        with open(path, encoding="latin-1") as fh:
            root = parse(fh.read())
    except ParseError as e:
        bad("%s: cannot parse as nginx syntax: %s" % (rel, e))
        return 1
    check(rel, root, min_mb)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
