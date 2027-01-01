# syntax=docker/dockerfile:1
FROM scratch
COPY --chmod=0755 bin/sbx-chart /usr/local/bin/sbx-chart
COPY skills/ /usr/local/share/sbx-profiles/research/skills/
