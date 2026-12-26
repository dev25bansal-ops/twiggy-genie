// Shared domain types for the Twiggy commerce backend.

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';
export type Allergen = 'dairy' | 'egg' | 'gluten' | 'peanut' | 'shellfish' | 'soy' | 'tree_nut';
export const ALLERGENS: Allergen[] = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'];
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: Allergen[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface Address {
  label?: string;
  line1: string;
  city: string;
  lat?: number;
  lng?: number;
  pincode?: string;
}

export interface UserProfile {
  diet: Diet;
  allergens: Allergen[];
  city: string;
  address: Address | null;
  budget: number | null;
}

export interface User {
  id: string;
  email: string;
  name: string;
  profile: UserProfile;
  createdAt: string;
}

export interface CartItem {
  dish_id: string;
  name: string;
  restaurant_id: string;
  qty: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  spice_level: number;
  allergens: Allergen[];
  jain_friendly: boolean;
}

export interface Cart {
  user_id: string;
  restaurant_id: string | null;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
}

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';

export const ORDER_FLOW: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export interface OrderItem extends CartItem {}

export interface OrderEvent {
  status: OrderStatus;
  at: string;
  note?: string;
}

export interface Order {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  status: OrderStatus;
  eta_minutes: number;
  address: Address | null;
  confirmation_id: string;
  placed_at: string;
  updated_at: string;
  events: OrderEvent[];
  /** minutes until the next simulator transition, when one is scheduled */
  next_transition_eta_minutes?: number | null;
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta?: number;
  open_now?: boolean;
  jain?: boolean;
  exclude_allergens?: Allergen[];
  lat?: number;
  lng?: number;
  limit?: number;
}

export interface RestaurantSearchResult extends Restaurant {
  distance_km: number;
  min_eta_minutes: number;
  min_price: number;
  matching_dishes_count: number;
}

export interface DishSearchFilters {
  query?: string;
  cuisine?: string;
  city?: string;
  veg_type?: VegType;
  jain?: boolean;
  max_price?: number;
  min_price?: number;
  max_spice?: number;
  min_spice?: number;
  max_eta_minutes?: number;
  min_rating?: number;
  exclude_allergens?: Allergen[];
  limit?: number;
  user_city?: string;
  lat?: number;
  lng?: number;
}

export interface DishWithEta extends Dish {
  restaurant_name: string;
  restaurant_city: string;
  restaurant_rating: number;
  restaurant_is_open: boolean;
  eta_minutes: number;
  distance_km: number;
}

export class DomainError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number = 400,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
