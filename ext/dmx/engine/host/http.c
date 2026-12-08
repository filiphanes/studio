/* http.c — a tiny blocking HTTP/1.1 client for the hub's /files API (see
 * host.h). Plain http:// only: the hub's STUDIO_HTTP_URL is local. */
#include "host.h"

#include <netdb.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static int send_all(int fd, const void *buf, size_t len)
{
    const char *p = buf;
    while (len) {
        ssize_t n = send(fd, p, len, 0);
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

/* Percent-encode a path (keeps '/' and unreserved characters). */
static void encode_path(const char *in, char *out, size_t cap)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)in; *p && o + 4 < cap; p++) {
        if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') ||
            strchr("/-._~", *p)) out[o++] = (char)*p;
        else { out[o++] = '%'; out[o++] = hex[*p >> 4]; out[o++] = hex[*p & 15]; }
    }
    out[o] = 0;
}

int http_put(const char *path, const char *ctype, const void *body, size_t len, char *err, size_t errcap)
{
    const char *u = H.http_url;
    if (strncmp(u, "http://", 7)) { snprintf(err, errcap, "STUDIO_HTTP_URL is not http:// (%s)", u); return -1; }
    char host[256], port[8] = "80";
    const char *h = u + 7, *slash = strchr(h, '/');
    size_t hl = slash ? (size_t)(slash - h) : strlen(h);
    if (hl >= sizeof host) { snprintf(err, errcap, "bad STUDIO_HTTP_URL"); return -1; }
    memcpy(host, h, hl);
    host[hl] = 0;
    char *colon = strrchr(host, ':');
    if (colon && !strchr(colon, ']')) { snprintf(port, sizeof port, "%s", colon + 1); *colon = 0; }
    if (host[0] == '[') { memmove(host, host + 1, strlen(host)); char *rb = strchr(host, ']'); if (rb) *rb = 0; }

    struct addrinfo hints = { 0 }, *res = NULL;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host, port, &hints, &res) || !res) { snprintf(err, errcap, "cannot resolve %s", host); return -1; }
    int fd = -1;
    for (struct addrinfo *a = res; a; a = a->ai_next) {
        fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd < 0) continue;
        struct timeval tv = { 10, 0 };
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
#ifdef SO_NOSIGPIPE
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
        if (connect(fd, a->ai_addr, a->ai_addrlen) == 0) break;
        close(fd);
        fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) { snprintf(err, errcap, "cannot connect to %s:%s", host, port); return -1; }

    char epath[1024];
    encode_path(path, epath, sizeof epath);
    char head[2048];
    int n = snprintf(head, sizeof head,
                     "PUT %s HTTP/1.1\r\nHost: %s:%s\r\nContent-Type: %s\r\nContent-Length: %zu\r\n"
                     "x-studio-files-token: %s\r\nConnection: close\r\n\r\n",
                     epath, host, port, ctype, len, H.files_token);
    int status = -1;
    if (send_all(fd, head, (size_t)n) || (len && send_all(fd, body, len))) {
        snprintf(err, errcap, "send failed");
    } else {
        char buf[1024];
        ssize_t got = recv(fd, buf, sizeof buf - 1, 0);
        if (got > 12) {
            buf[got] = 0;
            status = atoi(buf + 9);
            if (status >= 300) {
                char *b = strstr(buf, "\r\n\r\n");
                snprintf(err, errcap, "HTTP %d%s%.200s", status, b ? ": " : "", b ? b + 4 : "");
            }
        } else snprintf(err, errcap, "no HTTP response");
    }
    close(fd);
    return status;
}
