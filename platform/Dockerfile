#
# Go platform / dashboard BFF (platform/cmd/server). Embeds the static
# bundle + templates via go:embed (embed.go). The dashboard's Tailwind
# CSS is compiled IN-IMAGE below from the templates in this build, so a
# template class change can never ship unstyled; the committed
# static/tailwind.css only serves local `go run` (scripts/build-tailwind.sh
# refreshes it). The creative-designer bundle stays a committed artifact —
# rebuild it and re-run the fanout before building this image
# (see scripts/run-dashboard.sh).
#
# Build (from repo root):
#   docker build -f platform/Dockerfile -t promovolve/platform:dev platform

# ---- css stage ----
# Shared Tailwind lockfile keeps local and in-image CSS builds aligned.
FROM node:26-alpine AS css
ARG BUILDKIT_SBOM_SCAN_STAGE=true
WORKDIR /css
COPY tailwind/package.json tailwind/package-lock.json ./tailwind/
RUN npm --prefix tailwind ci --include=dev --ignore-scripts
COPY tailwind.config.js tailwind.input.css ./
COPY templates ./templates
COPY static/passkey.js ./static/passkey.js
RUN ./tailwind/node_modules/.bin/tailwindcss -c tailwind.config.js -i tailwind.input.css -o tailwind.css --minify

# ---- build stage ----
FROM golang:1.27 AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
# Freshly compiled CSS replaces the committed copy BEFORE go:embed runs.
COPY --from=css /css/tailwind.css static/tailwind.css
# Static binary so it runs on a distroless base.
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags=-s -o /out/server ./cmd/server

# ---- runtime stage ----
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/server /server

EXPOSE 9090
ENTRYPOINT ["/server"]
