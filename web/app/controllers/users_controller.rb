class UsersController < ApplicationController
  def new
    @user = User.new
  end

  def create
    @user = User.new(params.expect(user: %i[name email password]))

    if @user.save
      sign_in(@user)
      redirect_to root_path, notice: "Welcome to Pickup, #{@user.name}."
    else
      render :new, status: :unprocessable_entity
    end
  end
end
