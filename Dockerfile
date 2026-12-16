FROM --platform=$BUILDPLATFORM node:26-bookworm-slim AS ui
WORKDIR /src
COPY package*.json ./
COPY client/package.json client/
COPY web/package.json web/
RUN npm ci -w web
COPY web web
RUN npm run build -w web
FROM --platform=$BUILDPLATFORM golang:1.27-bookworm AS build
WORKDIR /src/server
COPY server/go.* ./
RUN go mod download
COPY server .
COPY --from=ui /src/server/internal/web/dist internal/web/dist
ARG TARGETARCH
RUN --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 GOARCH=$TARGETARCH go build -trimpath -o /myrmivo ./cmd/myrmivo
FROM scratch
LABEL org.opencontainers.image.source="https://github.com/myrmivo/myrmivo"
COPY --from=build /myrmivo /
USER 65532:65532
ENTRYPOINT ["/myrmivo"]
