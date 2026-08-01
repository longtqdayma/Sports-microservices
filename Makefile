.PHONY: up down logs demo token seed ps rebuild

up:            ## Khởi động toàn bộ stack (local)
	cp -n .env.example .env || true
	docker compose -f infra/docker-compose.yml --env-file .env up -d --build

down:
	docker compose -f infra/docker-compose.yml --env-file .env down -v

ps:
	docker compose -f infra/docker-compose.yml ps

logs:
	docker compose -f infra/docker-compose.yml logs -f --tail=120

rebuild:
	docker compose -f infra/docker-compose.yml --env-file .env up -d --build --force-recreate

demo:          ## Chạy kịch bản end-to-end đặt chỗ + thanh toán MoMo
	bash scripts/demo-e2e.sh

token:         ## Lấy access token của driver demo
	bash scripts/get-token.sh driver01 Passw0rd!

test:          ## Chạy 33 test (cần Postgres local ở /tmp:5433 cho e2e)
	npm test

openapi:       ## Xem API documentation bằng Swagger UI tại http://localhost:8081
	docker run --rm -p 8081:8080 -e SWAGGER_JSON=/spec/voltgo-api.yaml \
	  -v $(PWD)/docs/openapi:/spec swaggerapi/swagger-ui
