# `list_skills`

Lists enabled skills visible to the current session. Optional `query` filters
names and descriptions by a case-insensitive substring. Results contain only
`name` and `description`; disabled or untrusted-workspace skills are not
exposed. An empty match returns `{"skills":[]}`.

```json
{ "query": "testing" }
```

The operation is read-only and does not install, enable, activate or run a
skill. Use `activate_skill` with an exact returned name to load its full
instructions and resources. That activation retains its existing permission
policy.
