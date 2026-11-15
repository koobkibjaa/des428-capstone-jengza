## Boot
    cp .env.example .env            # Windows: copy .env.example .env
    docker compose up -d --build --wait


## Reset to first boot
    docker compose down -v
    docker compose up -d --build --wait

## Where things are
| What | URL |
|---|---|
| The app, through the gateway | http://localhost:3000 |
| Keycloak admin | http://localhost:8081 |
| RabbitMQ management | http://localhost:15672 |
| Jaeger (traces) | http://localhost:16686 |
| Prometheus | http://localhost:9090 |
| Grafana | http://localhost:3001 |

## Seeded logins (password for all: `eDemand-2026!`)
| Role | Email |
|---|---|
| Customer | nong@example.com, somchai@example.com, aom@example.com |
| Provider | sparkle@example.com, fixit@example.com |
| Admin | admin@edemand.test |

## Four demo scripts

### Beat 1: happy path
    bash scripts/beat1-happy-path.sh
expected output:

### Beat 2: failure recovery
    bash scripts/beat2-failure-recovery.sh
expected output:

### Beat 3: auth rejection
    bash scripts/beat3-auth-rejection.sh
expected output:

### Beat 4: find the trace
    bash scripts/beat4-find-the-trace.sh
expected output:
