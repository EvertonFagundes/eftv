# schemas/payment.py - Schemas de pagamentos e checkout
from datetime import datetime
from uuid import UUID

from pydantic import AliasChoices, BaseModel, ConfigDict, EmailStr, Field


class PaymentBase(BaseModel):
    amount_cents: int = Field(..., ge=0)
    currency: str = Field(default="BRL", pattern="^[A-Z]{3}$")
    payment_method: str | None = Field(None, pattern="^(pix|credit_card|boleto|saldo_mp)$")


class PaymentCreate(PaymentBase):
    user_id: UUID
    subscription_id: UUID | None = None
    plan_id: UUID | None = None
    mercadopago_payment_id: str | None = Field(None, max_length=100)
    mercadopago_preference_id: str | None = Field(None, max_length=100)
    status: str = Field(
        default="pending", pattern="^(pending|approved|rejected|refunded|cancelled)$"
    )
    paid_at: datetime | None = None
    metadata: dict = Field(default_factory=dict)


class PaymentResponse(PaymentBase):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    user_id: UUID | None
    subscription_id: UUID | None
    plan_id: UUID | None
    mercadopago_payment_id: str | None
    mercadopago_preference_id: str | None
    status: str
    paid_at: datetime | None
    # No ORM o atributo chama-se extra_metadata (metadata e reservado).
    metadata: dict = Field(
        default_factory=dict,
        validation_alias=AliasChoices("metadata", "extra_metadata"),
    )
    created_at: datetime

    @property
    def amount_formatted(self) -> str:
        return f"{self.amount_cents / 100:.2f} {self.currency}"


class PaymentHistoryItem(BaseModel):
    """Cobranca exibida no historico da conta do proprio assinante.

    Nao inclui o metadata bruto do webhook: ele pode conter dados do meio de
    pagamento que o app nao precisa conhecer.
    """

    id: UUID
    amount_cents: int
    currency: str
    status: str
    payment_method: str | None
    paid_at: datetime | None
    created_at: datetime


class PaymentHistoryResponse(BaseModel):
    payments: list[PaymentHistoryItem]


class PaymentWebhook(BaseModel):
    """Schema para webhook do Mercado Pago (dados brutos)."""

    action: str
    api_version: str
    data: dict
    date_created: str
    id: int
    live_mode: bool
    type: str
    user_id: str


class CheckoutRequest(BaseModel):
    """Request para criar checkout no Mercado Pago."""

    plan_id: UUID
    payment_method: str | None = Field(None, pattern="^(pix|credit_card|boleto)$")
    # Campos opcionais para preencher dados do pagador
    payer_email: EmailStr | None = None
    payer_name: str | None = Field(None, max_length=255)
    payer_phone: str | None = Field(None, max_length=20)
    payer_cpf: str | None = Field(None, pattern=r"^\d{11}$")
    # URL de retorno (sucesso/falha/pendente)
    back_urls: dict | None = None  # {"success": "...", "failure": "...", "pending": "..."}
    # "android": volta para checkout.html?app=1, que reabre o app.
    app_platform: str | None = Field(None, pattern="^(android|ios)$")


class CheckoutResponse(BaseModel):
    """Response com URL de checkout do Mercado Pago."""

    preference_id: str
    init_point: str  # URL para redirecionar o usuário
    sandbox_init_point: str | None = None
    expires_at: datetime


class SubscriptionResponse(BaseModel):
    """Response de assinatura do usuário logado."""

    model_config = ConfigDict(from_attributes=True)

    id: UUID
    plan_id: UUID
    plan_name: str
    status: str
    current_period_start: datetime
    current_period_end: datetime
    trial_end: datetime | None
    cancel_at_period_end: bool
    auto_renew: bool
    days_remaining: int
    is_active: bool
    is_trial: bool


class SubscriptionOverview(BaseModel):
    """Resumo usado pela tela "Minha assinatura" do app.

    Junta plano + assinatura em uma unica chamada: o app mostra status, dias
    restantes, preco e o botao de assinar sem precisar de varias requisicoes.
    """

    subscription_id: UUID | None
    plan_id: UUID
    plan_name: str
    plan_description: str | None
    price_cents: int
    currency: str
    interval: str
    max_devices: int
    max_streams: int
    # active | trial | pending | past_due | cancelled | expired | none
    status: str
    days_remaining: int
    current_period_end: datetime | None
    trial_end: datetime | None
    cancel_at_period_end: bool
    auto_renew: bool
    has_access: bool
    # Forma de pagamento usada na ultima cobranca aprovada (ex.: "visa").
    payment_method: str | None = None
    payment_last_four: str | None = None
