/* tree_addr.c — path parse ("/fixture/5/address" → location + leaf). */
#include "tree_priv.h"

int split_addr(const char *addr, seg_t segs[10])
{
    int n = 0;
    if (!addr || addr[0] != '/') return 0;
    const char *s = addr + 1;
    while (*s && n < 10) {
        const char *e = s;
        while (*e && *e != '/') e++;
        if (e > s) { segs[n].p = s; segs[n].len = (int)(e - s); n++; }
        s = e;
        if (*s == '/') s++;
    }
    return n;
}
int seg_eq(const seg_t *sg, const char *lit)
{
    size_t l = strlen(lit);
    return (size_t)sg->len == l && memcmp(sg->p, lit, l) == 0;
}
long long seg_num(const seg_t *sg)
{
    char tmp[32];
    if (sg->len >= (int)sizeof(tmp)) return 0;
    memcpy(tmp, sg->p, (size_t)sg->len); tmp[sg->len] = 0;
    return strtoll(tmp, NULL, 10);
}
double seg_fnum(const seg_t *sg)
{
    char tmp[32];
    if (sg->len >= (int)sizeof(tmp)) return 0;
    memcpy(tmp, sg->p, (size_t)sg->len); tmp[sg->len] = 0;
    return strtod(tmp, NULL);
}

/* The leaf is always the path's last segment, so it is NUL-terminated. */
int parse_loc(const char *addr, tree_loc_t *L)
{
    seg_t sg[10];
    int n = split_addr(addr, sg);
    if (n == 0) return -1;
    memset(L, 0, sizeof *L);
    L->leaf = "";

    if (seg_eq(&sg[0], "family") && n >= 2) {
        L->loc = LOC_FAM; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : ""; return 0;
    }
    if (seg_eq(&sg[0], "channel_type") && n >= 2) {
        L->loc = LOC_CT; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : ""; return 0;
    }
    if (seg_eq(&sg[0], "fixture_type") && n >= 2) {
        L->loc = LOC_FT; L->id = seg_num(&sg[1]);
        if (n >= 4 && seg_eq(&sg[2], "channels")) {
            L->loc = LOC_FT_CHAN; L->slot = seg_num(&sg[3]);
            L->leaf = n >= 5 ? sg[4].p : "";
        } else if (n >= 4 && seg_eq(&sg[2], "gobos")) {
            L->loc = LOC_FT_GOBO; L->slot = seg_num(&sg[3]);
            L->leaf = n >= 5 ? sg[4].p : "";
        } else L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "fixture") && n >= 2) {
        L->loc = LOC_FIX; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : ""; return 0;
    }
    if (seg_eq(&sg[0], "group") && n >= 2) {
        L->loc = LOC_GRP; L->id = seg_num(&sg[1]);
        if (n >= 4 && seg_eq(&sg[2], "lines")) {
            L->loc = LOC_GRP_LINE; L->slot = seg_num(&sg[3]);
            L->leaf = n >= 5 ? sg[4].p : "";
        } else L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "preset") && n >= 2) {
        L->loc = LOC_PRE; L->id = seg_num(&sg[1]);
        if (n >= 6 && seg_eq(&sg[2], "values")) {
            L->loc = LOC_PRE_VAL; L->id2 = seg_num(&sg[3]); L->sub = seg_num(&sg[4]);
            L->universe = seg_num(&sg[5]);
        } else L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "cuelist") && n >= 2) {
        L->loc = LOC_CL; L->id = seg_num(&sg[1]);
        if (n >= 4 && seg_eq(&sg[2], "cues")) {
            L->loc = LOC_CUE; L->cue = seg_fnum(&sg[3]);
            if (n >= 8 && seg_eq(&sg[4], "values")) {
                L->loc = LOC_CUE_VAL; L->id2 = seg_num(&sg[5]); L->sub = seg_num(&sg[6]);
                L->universe = seg_num(&sg[7]);
            } else L->leaf = n >= 5 ? sg[4].p : "";
        } else L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "effect") && n >= 2) {
        L->loc = LOC_EFF; L->id = seg_num(&sg[1]);
        if (n >= 4 && seg_eq(&sg[2], "rows")) {
            L->loc = LOC_EFF_ROW; L->slot = seg_num(&sg[3]);
            L->leaf = n >= 5 ? sg[4].p : "";
        } else L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "programmer")) {
        if (n >= 5 && seg_eq(&sg[1], "values")) {
            L->loc = LOC_PROG_VAL; L->id2 = seg_num(&sg[2]); L->sub = seg_num(&sg[3]);
            L->universe = seg_num(&sg[4]);
        } else L->loc = LOC_PROG;
        return 0;
    }
    if (seg_eq(&sg[0], "universe") && n >= 2) {
        L->loc = LOC_UNI; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "interface") && n >= 2) {
        L->loc = LOC_IFACE; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "speedmaster") && n >= 2) {
        L->loc = LOC_SPEEDMASTER; L->id = seg_num(&sg[1]); L->leaf = n >= 3 ? sg[2].p : "";
        return 0;
    }
    if (seg_eq(&sg[0], "timecode") && n >= 2) {
        L->loc = LOC_TC; L->leaf = sg[1].p;
        return 0;
    }
    if (seg_eq(&sg[0], "master") && n >= 2) {
        L->loc = LOC_MASTER;
        if (seg_eq(&sg[1], "grand")) L->leaf = "grand";
        else if (seg_eq(&sg[1], "blackout")) L->leaf = "blackout";
        else L->id = seg_num(&sg[1]);
        return 0;
    }
    return -1;
}
