# Run NamasteVibe locally

Use Docker Compose v2 with Linux containers. Keep the two repositories side by side as
`NamasteVibe-Backend` and `NamasteVibe-Frontend`. Run these commands from the backend.

1. If you have no backend `.env`, copy `.env.example` to `.env`. Set
   `GUEST_SESSION_SECRET` using the generation command in the template.
2. Stop any local servers using ports 3000 or 5000.
3. Run `docker compose config --quiet` and then `docker compose up --build -d`.
4. Check `docker compose ps` and open http://localhost:3000 in your browser.
   Use a separate browser profile for the second guest. Tabs sharing a guest cookie cannot match.
5. To check saved reports after filing a test report, run
   `docker compose exec -e MODERATOR_MONGODB_URI=mongodb://mongo:27017/namastevibe backend npm run reports -- list`.
6. Run `docker compose down` to stop the stack. The reports volume survives this command.

The browser connects to localhost. Inside the stack the backend reaches MongoDB
by its service name, `mongo`. Compose uses its own local database even if your
backend environment file points elsewhere. Compose waits for the backend to pass
`GET /health/ready` before starting the frontend. This checks the same MongoDB
read used for guest admission. It returns 503 if the check fails. Outside Compose,
development without MongoDB skips this check. `GET /health/live` checks only HTTP
responsiveness. Neither endpoint verifies report writes or TURN connectivity.
Use `docker compose logs --tail 50 backend` to diagnose startup problems.

The frontend health check expects HTTP 200 on the homepage without redirects.
Check all three services with `docker compose ps`. A failed health check marks a
running service unhealthy. Docker retries a failed process up to three times
when it exits with a nonzero code. To inspect a service after repeated failures,
run `docker compose logs --tail 50 frontend` (or substitute `backend` or `mongo`).

This configuration uses development cookies and a private MongoDB network without
database authentication. Use only on a trusted development machine with test data.
Keep secrets out of Git. TURN is optional for local calls.
