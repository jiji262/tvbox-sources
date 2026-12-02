from family_service.app import create_app
from family_service.database import production_store

app = create_app(production_store)
